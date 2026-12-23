# Transport setup

Both transports serve MCP revision 2026-07-28 and 2025-era clients from the same server definition. A client that opens with `initialize` gets the 2025 behavior; a client that sends the per-request `_meta` envelope, or probes with `server/discover`, gets 2026-07-28.

## stdio

stdio is the default and is intended for Claude Desktop, ZCode, Cursor, and other clients that spawn a local process. Logs are written to stderr so stdout remains a pure MCP JSON-RPC channel.

```json
{
  "mcpServers": {
    "mytube": {
      "command": "npx",
      "args": ["-y", "mytube-mcp"],
      "env": {
        "MYTUBE_BASE_URL": "https://mytube.example.com",
        "MYTUBE_AUTH_MODE": "api-key",
        "MYTUBE_API_KEY": "replace-me"
      }
    }
  }
}
```

## Streamable HTTP

```bash
MCP_TRANSPORT=http \
MCP_HTTP_BIND=127.0.0.1 \
MCP_HTTP_PORT=3100 \
MCP_HTTP_BEARER_TOKEN='replace-with-a-long-random-token' \
npx -y mytube-mcp
```

- MCP endpoint: `POST /mcp`
- Health endpoint: `GET /healthz`
- Auth header when configured: `Authorization: Bearer ...`
- Request bodies over 4 MiB are answered with `413`

The transport is stateless for both protocol revisions. The server never issues `Mcp-Session-Id`, `GET /mcp` and `DELETE /mcp` answer `405`, and nothing is kept between requests, so instances can be replicated behind a plain load balancer. The rate limit and `MCP_MAX_IN_FLIGHT` apply per process.

A response is a single JSON object, or an SSE stream when a tool reports progress. Closing that stream cancels the request, and a waiting `download_video` call stops polling. The download itself continues in MyTube; use `cancel_download` to stop it.

2025-era HTTP clients cancel with a separate `notifications/cancelled` message instead, which a stateless server cannot match to the running request. Unless such a client also disconnects, its `await_completion` call keeps polling until the download ends or `MYTUBE_DOWNLOAD_POLL_TIMEOUT_MS` passes. stdio is unaffected.

### Origin and Host validation

- `Origin` is always checked. Requests without the header pass, which covers non-browser clients; a present value must be localhost or listed in `MCP_HTTP_ALLOWED_ORIGINS`, otherwise the answer is `403`.
- `Host` is checked when no bearer token is set, or when `MCP_HTTP_ALLOWED_HOSTS` is set. Localhost is always accepted.

Both variables take comma-separated hostnames without scheme or port, for example `MCP_HTTP_ALLOWED_HOSTS=mcp.example.com`. A reverse proxy that forwards its public hostname to an instance without a bearer token needs that hostname in `MCP_HTTP_ALLOWED_HOSTS`.

For remote access, terminate TLS in Caddy, nginx, or an equivalent reverse proxy. Keep the MCP process on a private network, set a long random bearer token, and restrict the proxy route to the intended clients. The server is single-tenant per process: every client shares the same MyTube credentials.

Example Caddy route:

```caddyfile
mcp.example.com {
  reverse_proxy 127.0.0.1:3100
}
```

Do not expose the unencrypted service directly to the public internet.
