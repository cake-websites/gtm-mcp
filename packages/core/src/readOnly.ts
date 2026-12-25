import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createErrorResponse, log } from "./utils/index.js";

/**
 * Cake fork: the only tools and actions this server exposes. Anything not
 * listed here - a tool or an action - is never registered, so an upstream merge
 * that adds a write path stays hidden until someone allows it here.
 *
 * `null` marks a tool without an `action` parameter.
 */
export const READ_ONLY_ACTIONS: Record<string, readonly string[] | null> = {
  gtm_account: ["get", "list"],
  gtm_built_in_variable: ["list"],
  gtm_client: ["get", "list"],
  gtm_container: ["get", "list", "lookup", "snippet"],
  gtag_destination: null,
  gtm_environment: ["get", "list"],
  gtm_folder: ["get", "list", "entities"],
  gtm_gtag_config: ["get", "list"],
  gtm_tag: ["get", "list"],
  gtm_template: ["get", "list"],
  gtm_transformation: ["get", "list"],
  gtm_trigger: ["get", "list"],
  gtm_variable: ["get", "list"],
  gtm_version_header: ["list", "latest"],
  gtm_version: ["get", "live"],
  gtm_workspace: ["get", "list", "getStatus"],
  gtm_zone: ["get", "list"],
};

/**
 * Cake fork: workspace edits added in edit mode. Nothing here publishes,
 * deletes, creates versions, or touches permissions - publishing stays a human
 * step in the GTM UI. `revert` only discards unpublished workspace changes.
 */
export const EDIT_ACTIONS: Record<string, readonly string[]> = {
  gtm_built_in_variable: ["create", "revert"],
  gtm_tag: ["create", "update", "revert"],
  gtm_trigger: ["create", "update", "revert"],
  gtm_variable: ["create", "update", "revert"],
};

/**
 * Cake fork: parameters that only disabled actions read, keyed by param name
 * (or `tool.param` where a name means different things per tool). A param is
 * dropped from the schema when none of its actions is enabled on that tool, so
 * a read server does not ship 20k-character write payload schemas. Params not
 * listed here are always kept - an upstream rename only makes a param visible.
 */
export const PARAM_ACTIONS: Record<string, readonly string[]> = {
  createOrUpdateConfig: ["create", "update"],
  fingerprint: ["update", "revert", "publish", "resolveConflict"],
  combineConfig: ["combine"],
  moveTagIdConfig: ["moveTagId"],
  entity: ["resolveConflict"],
  changeStatus: ["resolveConflict"],
  "gtm_account.config": ["update"],
  "gtm_built_in_variable.type": ["revert", "remove"],
  "gtm_built_in_variable.types": ["create", "remove"],
  "gtm_folder.tagId": ["moveEntitiesToFolder"],
  "gtm_folder.triggerId": ["moveEntitiesToFolder"],
  "gtm_folder.variableId": ["moveEntitiesToFolder"],
};

function usedParams(
  name: string,
  schema: Record<string, z.ZodType>,
  actions: readonly string[],
): Record<string, z.ZodType> {
  return Object.fromEntries(
    Object.entries(schema).filter(([param]) => {
      const users = PARAM_ACTIONS[`${name}.${param}`] ?? PARAM_ACTIONS[param];
      return !users || users.some((action) => actions.includes(action));
    }),
  );
}

export type GtmAuditEntry = {
  ts: string;
  tool: string;
  action: string;
  ids: Record<string, string>;
  result: "attempt" | "ok" | "error" | "refused";
};

export type GtmAccessPolicy =
  | { mode: "read" }
  | {
      mode: "edit";
      /** GTM account IDs edits may target. Required and non-empty. */
      accountAllowlist: string[];
      audit?: (entry: GtmAuditEntry) => void;
    };

const NUMERIC_ID = /^\d+$/;

type ToolArgs = [
  string,
  string,
  Record<string, z.ZodType>,
  (args: Record<string, unknown>, extra: unknown) => unknown,
];

function idsOf(args: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(args).filter(
      ([key, value]) => key.endsWith("Id") && typeof value === "string",
    ),
  ) as Record<string, string>;
}

/** IDs Google returned for the entity - e.g. the tagId of a tag just created. */
function createdIds(result: {
  isError?: boolean;
  content?: { text?: string }[];
}): Record<string, string> {
  if (result?.isError) return {};
  try {
    return idsOf(JSON.parse(result?.content?.[0]?.text ?? ""));
  } catch {
    return {};
  }
}

/** Wraps `server` so tool registrations are filtered through the action allowlists. */
export function accessControlledServer(
  server: McpServer,
  policy: GtmAccessPolicy = { mode: "read" },
): McpServer {
  const edit = policy.mode === "edit" ? policy : undefined;
  if (edit && edit.accountAllowlist.length === 0) {
    throw new Error("edit mode requires a non-empty GTM account allowlist");
  }

  // server.tool's overloads are typed per schema; this filter is schema-agnostic.
  const register = server.tool.bind(server) as unknown as (
    ...args: ToolArgs
  ) => unknown;

  const tool = (...args: unknown[]): unknown => {
    if (args.length !== 4) {
      throw new Error(
        `access filter expects server.tool(name, description, schema, handler), got ${args.length} arguments`,
      );
    }

    const [name, description, schema, handler] = args as ToolArgs;
    const allowed = READ_ONLY_ACTIONS[name];

    if (allowed === undefined) {
      log(`Skipping tool ${name}: not in the access allowlist`);
      return;
    }
    if (allowed === null) {
      if ("action" in schema) {
        throw new Error(`${name} has an action parameter but no allowlist`);
      }
      return register(name, description, schema, handler);
    }

    const writes = edit ? (EDIT_ACTIONS[name] ?? []) : [];
    const actions = [...allowed, ...writes] as [string, ...string[]];
    // Upstream descriptions still name every action, so the real list goes first.
    const note = edit
      ? `Edit server: only ${actions.join(", ")} exist here; ignore any other action named below. Edits land in the workspace; publishing happens in the GTM UI.`
      : `Read-only server: only ${actions.join(", ")} exist here; ignore any other action named below.`;

    const guarded = async (
      toolArgs: Record<string, unknown>,
      extra: unknown,
    ): Promise<unknown> => {
      const action = String(toolArgs.action);
      if (!actions.includes(action)) {
        return createErrorResponse(
          `${name} action '${action}' is disabled on this server`,
          "access",
        );
      }
      if (!edit || !writes.includes(action)) return handler(toolArgs, extra);

      const entry = {
        ts: new Date().toISOString(),
        tool: name,
        action,
        ids: idsOf(toolArgs),
      };
      // IDs are interpolated into API paths, so a non-numeric one (e.g.
      // "1/../../9") could reach another account past the accountId check.
      const badId = Object.entries(toolArgs).find(
        ([key, value]) =>
          key.endsWith("Id") &&
          value !== undefined &&
          !(typeof value === "string" && NUMERIC_ID.test(value)),
      );
      if (badId) {
        try {
          edit.audit?.({ ...entry, result: "refused" });
        } catch {
          log("Audit log write failed for refused edit");
        }
        return createErrorResponse(
          `${name} ${action} refused: ${badId[0]} must be a numeric GTM ID`,
          "access",
        );
      }
      if (
        typeof toolArgs.accountId !== "string" ||
        !edit.accountAllowlist.includes(toolArgs.accountId)
      ) {
        try {
          edit.audit?.({ ...entry, result: "refused" });
        } catch {
          log("Audit log write failed for refused edit");
        }
        return createErrorResponse(
          `${name} ${action} refused: GTM account ${String(toolArgs.accountId)} is not in this server's allowlist`,
          "access",
        );
      }

      try {
        edit.audit?.({ ...entry, result: "attempt" });
      } catch {
        return createErrorResponse(
          `${name} ${action} refused: audit log write failed`,
          "access",
        );
      }

      let result: {
        isError?: boolean;
        content?: { type?: string; text?: string }[];
      };
      try {
        result = (await handler(toolArgs, extra)) as typeof result;
      } catch (error) {
        result = createErrorResponse(`${name} ${action} failed`, error);
      }
      if (
        result.isError &&
        result.content?.some((item) =>
          /timed?\s*out|timeout|abort/i.test(item.text ?? ""),
        )
      ) {
        result.content.push({
          type: "text",
          text: "The edit outcome is unknown. Re-read the resource before retrying.",
        });
      }
      try {
        edit.audit?.({
          ...entry,
          ids: { ...createdIds(result), ...entry.ids },
          result: result?.isError ? "error" : "ok",
        });
      } catch {
        result.content?.push({
          type: "text",
          text: "Warning: the audit log could not record the edit outcome.",
        });
      }
      return result;
    };

    return register(
      name,
      `${note} ${description}`,
      {
        ...usedParams(name, schema, actions),
        action: z
          .enum(actions)
          .describe(
            `The operation to perform. Must be one of: ${actions.map((a) => `'${a}'`).join(", ")}.`,
          ),
      },
      guarded,
    );
  };

  // Only server.tool() is filtered. registerTool() would bypass the allowlists,
  // so it fails closed: an upstream move to it must extend this filter first.
  const registerTool = (name: unknown): never => {
    throw new Error(
      `${String(name)} uses registerTool(), which the access filter does not cover - extend accessControlledServer before registering it`,
    );
  };

  return new Proxy(server, {
    get: (target, prop, receiver): unknown => {
      if (prop === "tool") return tool;
      if (prop === "registerTool") return registerTool;
      return Reflect.get(target, prop, receiver);
    },
  });
}
