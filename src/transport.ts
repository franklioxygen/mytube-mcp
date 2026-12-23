import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { hostHeaderValidation, originValidation, toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  type McpServer,
} from "@modelcontextprotocol/server";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import type { Config } from "./config.js";
import { createSdkLogger, type Logger } from "./logging.js";

const isLoopbackBind = (bind: string): boolean => ["127.0.0.1", "localhost", "::1"].includes(bind.toLowerCase());

const sendJson = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};

class IpRateLimiter {
  private readonly counters = new Map<string, { startedAt: number; count: number }>();

  public constructor(private readonly limit: number) {}

  public allow(ip: string): boolean {
    const now = Date.now();
    const current = this.counters.get(ip);
    if (!current || now - current.startedAt >= 60_000) {
      this.counters.set(ip, { startedAt: now, count: 1 });
      return true;
    }
    current.count += 1;
    return current.count <= this.limit;
  }
}

/** Serves 2026-07-28 clients and, from the same factory, 2025-era clients that open with `initialize`. */
export const runStdio = (createServer: () => McpServer, logger: Logger): StdioServerHandle =>
  serveStdio(createServer, {
    onerror: (error) => logger.warn("MCP stdio transport error", { error: error.message }),
  });

export const startHttp = async (
  config: Config,
  logger: Logger,
  createServer: () => McpServer,
): Promise<Server> => {
  if (!isLoopbackBind(config.httpBind) && !config.httpBearerToken) {
    throw new Error("MCP_HTTP_BEARER_TOKEN is required when MCP_HTTP_BIND is not loopback.");
  }
  const limiter = new IpRateLimiter(config.httpRateLimitPerMinute);
  const onerror = (error: Error): void => logger.warn("MCP HTTP request failed", { error: error.message });
  // Stateless: every request gets its own server instance, for both protocol eras.
  const mcpHandler = createMcpHandler(createServer, { onerror, logger: createSdkLogger(logger) });
  const handleMcp = toNodeHandler(mcpHandler, { onerror });

  // The SDK handler checks neither header itself. Origin is always validated, as the spec requires. Without a
  // bearer token, Host is what stops DNS rebinding; with one, it is checked only when hosts are configured, so
  // reverse proxies that forward the public hostname keep working.
  const isOriginAllowed = originValidation([...localhostAllowedOrigins(), ...config.httpAllowedOrigins]);
  const isHostAllowed = !config.httpBearerToken || config.httpAllowedHosts.length > 0
    ? hostHeaderValidation([...localhostAllowedHostnames(), ...config.httpAllowedHosts])
    : () => true;

  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestPath = (request.url ?? "/").split("?", 1)[0];
    if (requestPath === "/healthz" && request.method === "GET") {
      sendJson(response, 200, { ok: true });
      return;
    }
    if (requestPath !== "/mcp") {
      sendJson(response, 404, { error: "Not found" });
      return;
    }
    if (!isHostAllowed(request, response) || !isOriginAllowed(request, response)) {
      return;
    }
    if (!limiter.allow(request.socket.remoteAddress ?? "unknown")) {
      sendJson(response, 429, { error: "Rate limited" }, { "Retry-After": "60" });
      return;
    }
    if (config.httpBearerToken && request.headers.authorization !== `Bearer ${config.httpBearerToken}`) {
      sendJson(response, 401, { error: "Unauthorized" });
      return;
    }
    await handleMcp(request, response);
  };

  const httpServer = createHttpServer((request, response) => {
    handleRequest(request, response).catch((error: unknown) => {
      logger.error("MCP HTTP request failed", { error: error instanceof Error ? error.message : String(error) });
      if (!response.headersSent) {
        sendJson(response, 500, { error: "MCP transport failure" });
      } else {
        response.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.httpPort, config.httpBind, () => resolve());
  });
  logger.info("MCP Streamable HTTP server listening", { bind: config.httpBind, port: config.httpPort, health: "/healthz" });
  httpServer.once("close", () => void mcpHandler.close());
  return httpServer;
};
