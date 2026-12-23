# Design comparison

The implementation follows the standalone bridge architecture in `documents/mcp-server-design.md`: TypeScript, the official MCP SDK, typed endpoint wrappers, two auth modes, dynamic capability gating, resources, prompts, stdio, Streamable HTTP, progress polling, redacted logs, upload-root checks, and bounded concurrency.

The design was compared with MyTube v1.10.11 before implementation. The following intentional adjustments preserve the design intent while matching the current backend:

1. MyTube’s actual session cookie is `mytube_auth_session`, not `mytube_session`. The CSRF middleware requires the `mytube_csrf` cookie and matching `x-csrf-token` header.
2. MyTube’s current API-key route table does not mark `/api/search`, `/api/check-video-download`, or the download-status/history routes as API-key reachable. Those tools are admin-session only. The implementation therefore favors the current security boundary over the conflicting MVP appendix.
3. Several MyTube endpoints return raw arrays or objects for frontend backward compatibility. The client accepts both raw responses and `{ success, data }` envelopes.
4. Admin-session configuration permits an omitted password until startup checks `/api/settings/password-enabled`. This supports MyTube owner mode, where login is disabled; a password is still required when the backend reports password login enabled.
5. Uploads are implemented through multipart requests, but remain disabled until `MCP_UPLOAD_ROOTS` is explicitly configured.
6. The protocol baseline moved from 2025-06-18 to 2026-07-28, using the split v2 SDK packages (`@modelcontextprotocol/server` and `@modelcontextprotocol/node`).

## Protocol revision 2026-07-28

- The HTTP transport is stateless. The design’s `Mcp-Session-Id` sessions and idle expiry are gone, and 2025-era clients are served statelessly too. No tool depended on session state: `download_id` and `task_id` are MyTube identifiers that clients already pass as ordinary arguments.
- The SDK builds a new server instance per HTTP request, so the in-flight cap is created once per process and shared. `download_video` with `await_completion` gives up its slot between polls, otherwise a few waiting downloads would block every other client.
- Catalog results (`server/discover` and the `*/list` methods) advertise a five-minute private TTL, because the catalog only changes on restart. `resources/read` returns live data and keeps `ttlMs: 0`.
- Reading an unknown video returns `-32602` with the URI in `data`, as the revision requires.
- Roots, Sampling, and MCP Logging are deprecated by the revision. The server never used them and logs to stderr.
- The Tasks extension (`io.modelcontextprotocol/tasks`) would suit `await_completion`, but its SDK support is still marked experimental, so progress notifications remain the mechanism.

The server deliberately does not expose the design’s out-of-scope settings, live-translation WebSocket, cloud-sync stream, database backup, hooks, passkeys, or shell operations.
