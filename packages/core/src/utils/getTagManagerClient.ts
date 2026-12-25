import { tagmanager } from "@googleapis/tagmanager";
import { GtmAuthProvider } from "../types/index.js";
import { log } from "./log.js";

export type TagManagerClient = ReturnType<typeof tagmanager>;

export async function getTagManagerClient(
  auth: GtmAuthProvider,
): Promise<TagManagerClient> {
  try {
    const token = await auth.getAccessToken();

    return tagmanager({
      version: "v2",
      timeout: 30_000,
      headers: {
        Authorization: `Bearer ${token}`,
      },
      // The default also repeats PUT. A repeat of an update that did land fails
      // on its used fingerprint, which reports a saved change as a conflict.
      retryConfig: { httpMethodsToRetry: ["GET", "HEAD", "OPTIONS"] },
    });
  } catch (error) {
    log("Error creating Tag Manager client:", error);
    throw error;
  }
}
