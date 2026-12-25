// Exercises the GTM tools against a mocked Google API: no request leaves the process.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import {
  createStaticTokenAuth,
  registerGtmTools,
} from "../packages/core/dist/index.js";

// Anything the mocks below miss fails here instead of reaching Google.
Socket.prototype.connect = () => assert.fail("a test opened a connection");

// The Google client is CommonJS and builds a Gaxios per call, so patch the class.
const { Gaxios } = createRequire(import.meta.url)("gaxios");
let requests = [];
let reply;
const fetchImplementation = async (input, init) => {
  const url = new URL(input);
  requests.push({ method: init.method ?? "GET", url });
  const { status = 200, body = {} } = reply(url, requests.length);
  return Response.json(body, { status });
};
const send = Gaxios.prototype.request;
Gaxios.prototype.request = function (options) {
  assert.equal(options.timeout, 30_000);
  return send.call(this, { ...options, fetchImplementation });
};
globalThis.fetch = async (input) => assert.fail(`unmocked fetch: ${input}`);

const handlers = {};
registerGtmTools(
  {
    tool: (name, _description, _schema, handler) => (handlers[name] = handler),
  },
  { auth: createStaticTokenAuth({ accessToken: "smoke-test-token" }) },
  undefined,
  { mode: "edit", accountAllowlist: ["1"] },
);

async function call(tool, args, respond) {
  requests = [];
  reply = respond;
  const result = await handlers[tool](args, {});
  const text = result.content[0].text;
  return { isError: Boolean(result.isError), text };
}

const workspace = { accountId: "1", containerId: "2", workspaceId: "3" };
const workspacePath = "/tagmanager/v2/accounts/1/containers/2/workspaces/3";

// Answers page one, then page two for the token page one handed out.
const twoPages = (first, second) => (url) =>
  url.searchParams.get("pageToken") === "next"
    ? { body: second }
    : { body: { ...first, nextPageToken: "next" } };

// Lists that offer the caller no page token must return every page.
const accounts = await call(
  "gtm_account",
  { action: "list" },
  twoPages(
    { account: [{ accountId: "1" }] },
    { account: [{ accountId: "2" }] },
  ),
);
assert.deepEqual(JSON.parse(accounts.text), {
  account: [{ accountId: "1" }, { accountId: "2" }],
});

const entities = await call(
  "gtm_folder",
  { ...workspace, action: "entities", folderId: "4" },
  twoPages(
    { tag: [{ tagId: "1" }], trigger: [{ triggerId: "5" }] },
    { tag: [{ tagId: "2" }], variable: [{ variableId: "6" }] },
  ),
);
assert.deepEqual(JSON.parse(entities.text), {
  tag: [{ tagId: "1" }, { tagId: "2" }],
  trigger: [{ triggerId: "5" }],
  variable: [{ variableId: "6" }],
});

// The client appends /built_in_variables:revert itself.
await call(
  "gtm_built_in_variable",
  { ...workspace, action: "revert", type: "pageUrl" },
  () => ({ body: { enabled: false } }),
);
assert.equal(
  requests[0].url.pathname,
  `${workspacePath}/built_in_variables:revert`,
);
assert.equal(requests[0].url.searchParams.get("type"), "pageUrl");

for (const [tool, id, collection] of [
  ["gtm_tag", "tagId", "tags"],
  ["gtm_trigger", "triggerId", "triggers"],
  ["gtm_variable", "variableId", "variables"],
]) {
  const target = { ...workspace, [id]: "7" };

  // Without a fingerprint, a revert discards edits the caller never saw.
  const blind = await call(tool, { ...target, action: "revert" }, () => ({}));
  assert.ok(blind.isError, `${tool} revert must require a fingerprint`);
  assert.match(blind.text, /fingerprint is required for revert action/);
  assert.equal(requests.length, 0, `${tool} must not call Google`);

  await call(
    tool,
    { ...target, action: "revert", fingerprint: "9" },
    () => ({}),
  );
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url.pathname,
    `${workspacePath}/${collection}/7:revert`,
  );
  assert.equal(requests[0].url.searchParams.get("fingerprint"), "9");
}

// A repeated update sends a used fingerprint, so an edit that landed would be
// reported as a conflict. The first error must reach the caller.
const update = await call(
  "gtm_tag",
  {
    ...workspace,
    action: "update",
    tagId: "7",
    fingerprint: "9",
    createOrUpdateConfig: { name: "t", type: "html" },
  },
  (_url, attempt) =>
    attempt === 1
      ? { status: 503, body: { error: { code: 503, message: "backend" } } }
      : { status: 400, body: { error: { code: 400, message: "conflict" } } },
);
assert.equal(requests.length, 1, "an update must be sent once");
assert.equal(requests[0].method, "PUT");
assert.ok(update.isError);
assert.match(update.text, /503/);

// Reads are safe to repeat, so they still recover from a brief failure.
const read = await call(
  "gtm_tag",
  { ...workspace, action: "get", tagId: "7" },
  (_url, attempt) =>
    attempt === 1 ? { status: 503 } : { body: { tagId: "7" } },
);
assert.equal(requests.length, 2, "a read must be retried");
assert.deepEqual(JSON.parse(read.text), { tagId: "7" });

for (const action of ["get", "list"]) {
  const result = await call(
    "gtm_environment",
    {
      action,
      accountId: "1",
      containerId: "2",
      environmentId: "3",
      page: 1,
      itemsPerPage: 50,
    },
    () => ({
      body:
        action === "get"
          ? { name: "test", authorizationCode: "private" }
          : { environment: [{ name: "test", authorizationCode: "private" }] },
    }),
  );
  assert.match(result.text, /test/);
  assert.doesNotMatch(result.text, /authorizationCode|private/);
}

const { requestGoogleToken } =
  await import("../packages/core/dist/auth/tokenCache.js");
globalThis.fetch = async (_url, options) => {
  assert.ok(options.signal instanceof AbortSignal);
  return Response.json({ access_token: "test" });
};
assert.equal(
  (await requestGoogleToken("https://example.invalid/token", {})).accessToken,
  "test",
);

console.log("smoke-core: ok");
