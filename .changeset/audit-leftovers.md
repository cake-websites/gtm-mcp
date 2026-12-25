---
"google-tag-manager-mcp-core": patch
"google-tag-manager-mcp-server": patch
---

Fix wrong or partial results in the GTM tools:

- `gtm_account` `list` and `gtm_folder` `entities` return every page instead of the first one.
- `gtm_built_in_variable` `revert` calls the right URL.
- `revert` on tags, triggers and variables now requires the `fingerprint`, as documented, so it cannot discard someone else's newer edit.
- Updates are no longer retried automatically, which could report a saved change as failed.
