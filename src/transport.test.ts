import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport, type ClientOptions } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig, type Config } from "./config.js";
import type { Logger } from "./logging.js";
import type { MyTubeApi } from "./mytube/endpoints.js";
import { MyTubeError } from "./mytube/errors.js";
import { createMcpServerFactory } from "./server.js";
import { startHttp } from "./transport.js";

const PROTOCOL_VERSION = "2026-07-28";
const silentLogger: Logger = { error: () => undefined, warn: () => undefined, info: () => undefined, debug: () => undefined };
const modern: ClientOptions = { versionNegotiation: { mode: { pin: PROTOCOL_VERSION } } };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

const makeConfig = (overrides: Partial<Config> = {}): Config => ({
  ...parseConfig({ MYTUBE_BASE_URL: "https://mytube.example.com", MYTUBE_AUTH_MODE: "admin-session", MCP_TRANSPORT: "http" }),
  httpPort: 0,
  downloadPollIntervalMs: 5,
  ...overrides,
});

const serve = async (api: Partial<MyTubeApi> = {}, overrides: Partial<Config> = {}): Promise<URL> => {
  const config = makeConfig(overrides);
  const server: Server = await startHttp(config, silentLogger, createMcpServerFactory(api as MyTubeApi, config, silentLogger));
  cleanups.push(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
};

const connect = async (url: URL, options: ClientOptions = {}, headers: Record<string, string> = {}) => {
  const responses: Response[] = [];
  const client = new Client({ name: "test", version: "1.0.0" }, options);
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      responses.push(response);
      return response;
    },
  }));
  cleanups.push(() => client.close());
  return { client, responses };
};

const postRaw = (url: URL, method: string, headers: Record<string, string> = {}, params: Record<string, unknown> = {}) =>
  fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "raw", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

/** fetch() refuses to override Host, so header-spoofing requests go through node:http. */
const statusOf = (url: URL, path: string, headers: Record<string, string>): Promise<number | undefined> =>
  new Promise((resolve, reject) => {
    httpRequest({ host: url.hostname, port: url.port, path, method: "GET", headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject).end();
  });

describe("protocol revision 2026-07-28", () => {
  it("serves server/discover without a handshake or session", async () => {
    const response = await postRaw(await serve(), "server/discover");
    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    const { result } = await response.json() as { result: Record<string, unknown> };
    expect(result).toMatchObject({
      resultType: "complete",
      supportedVersions: [PROTOCOL_VERSION],
      ttlMs: 300_000,
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "mytube-mcp" } },
    });
  });

  it("marks the fixed catalog as cacheable but live resource reads as immediately stale", async () => {
    const url = await serve({ getSystemVersion: async () => ({ currentVersion: "1.10.11" }) as never });
    const list = await (await postRaw(url, "tools/list")).json() as { result: Record<string, unknown> };
    expect(list.result).toMatchObject({ ttlMs: 300_000, cacheScope: "private" });
    const uri = "mytube://system/version";
    const read = await (await postRaw(url, "resources/read", { "Mcp-Name": uri }, { uri })).json() as { result: Record<string, unknown> };
    expect(read.result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
  });

  it("rejects requests whose headers disagree with the body", async () => {
    const response = await postRaw(await serve(), "tools/list", { "Mcp-Method": "prompts/list" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32020 } });
  });

  it("reports a missing video as an invalid-params resource error", async () => {
    const url = await serve({ getVideo: async () => { throw new MyTubeError("MYTUBE_NOT_FOUND", "Resource not found", 404); } });
    const { client } = await connect(url, modern);
    await expect(client.readResource({ uri: "mytube://library/videos/missing" }))
      .rejects.toMatchObject({ code: -32602, data: { uri: "mytube://library/videos/missing" } });
  });
});

describe.each([
  ["2026-07-28", modern, "modern"],
  ["2025-era", {}, "legacy"],
] as const)("%s clients", (_name, options, era) => {
  it("list and call tools over the same stateless endpoint", async () => {
    const url = await serve({ getSystemVersion: async () => ({ currentVersion: "1.10.11" }) as never });
    const { client, responses } = await connect(url, options);
    expect(client.getProtocolEra()).toBe(era);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("get_system_version");
    const result = await client.callTool({ name: "get_system_version", arguments: {} });
    expect(result.structuredContent).toEqual({ currentVersion: "1.10.11" });
    expect(responses.every((response) => response.headers.get("mcp-session-id") === null)).toBe(true);
  });

  it("accept numeric prompt arguments, which are strings on the wire", async () => {
    const { client } = await connect(await serve(), options);
    const prompt = await client.getPrompt({ name: "find-and-download", arguments: { query: "cats", max: "3" } });
    expect(JSON.stringify(prompt.messages)).toContain("limit 3");
  });

  it("receive strictly increasing download progress", async () => {
    const polls = [10, 10, 40, 30, 90];
    const url = await serve({
      downloadVideo: async () => ({ downloadId: "d1" }),
      getDownloadStatus: async () => {
        const progress = polls.shift();
        return { activeDownloads: progress === undefined ? [] : [{ id: "d1", title: "Clip", progress }], queuedDownloads: [] } as never;
      },
      getDownloadHistory: async () => ({ history: [{ id: "d1", status: "success", videoId: "v1" }] }) as never,
    });
    const { client } = await connect(url, options);
    const seen: number[] = [];
    const result = await client.callTool(
      { name: "download_video", arguments: { url: "https://youtu.be/example", await_completion: true } },
      { onprogress: ({ progress }) => seen.push(progress) },
    );
    expect(result.structuredContent).toMatchObject({ state: "success", videoId: "v1" });
    expect(seen).toEqual([10, 40, 90]);
  });
});

describe("cancellation and concurrency across stateless requests", () => {
  const endlessDownload = () => ({
    downloadVideo: async () => ({ downloadId: "d1" }),
    getDownloadStatus: vi.fn(async () => ({ activeDownloads: [{ id: "d1", progress: 1 }], queuedDownloads: [] }) as never),
  });
  const awaitDownload = { name: "download_video", arguments: { url: "https://youtu.be/example", await_completion: true } };

  it("stops polling once the client closes the response stream", async () => {
    const api = endlessDownload();
    const { client } = await connect(await serve(api), modern);
    const controller = new AbortController();
    const call = client.callTool(awaitDownload, { signal: controller.signal, onprogress: () => undefined });
    await vi.waitFor(() => expect(api.getDownloadStatus.mock.calls.length).toBeGreaterThan(2));
    controller.abort();
    await expect(call).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const settled = api.getDownloadStatus.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(api.getDownloadStatus.mock.calls.length).toBe(settled);
  });

  it("applies MCP_MAX_IN_FLIGHT to the process, not to each request's server instance", async () => {
    let active = 0;
    let peak = 0;
    const url = await serve({
      getSystemVersion: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return { currentVersion: "1.10.11" } as never;
      },
    }, { maxInFlight: 2 });
    const { client } = await connect(url, modern);
    await Promise.all(Array.from({ length: 8 }, () => client.callTool({ name: "get_system_version", arguments: {} })));
    expect(peak).toBe(2);
  });

  it("does not let a waiting download hold the only slot", async () => {
    const api = { ...endlessDownload(), getSystemVersion: async () => ({ currentVersion: "1.10.11" }) as never };
    const { client } = await connect(await serve(api, { maxInFlight: 1 }), modern);
    const controller = new AbortController();
    const waiting = client.callTool(awaitDownload, { signal: controller.signal }).catch(() => undefined);
    await vi.waitFor(() => expect(api.getDownloadStatus).toHaveBeenCalled());
    const result = await client.callTool({ name: "get_system_version", arguments: {} }, { timeout: 2_000 });
    expect(result.isError).toBeFalsy();
    controller.abort();
    await waiting;
  });
});

describe("HTTP guards", () => {
  it("rejects untrusted origins and accepts absent, local, and configured ones", async () => {
    const url = await serve({}, { httpAllowedOrigins: ["app.example.com"] });
    expect((await postRaw(url, "server/discover", { Origin: "https://evil.example" })).status).toBe(403);
    expect((await postRaw(url, "server/discover", { Origin: "http://localhost:6274" })).status).toBe(200);
    expect((await postRaw(url, "server/discover", { Origin: "https://app.example.com" })).status).toBe(200);
  });

  it("rejects rebound Host headers when no bearer token protects the endpoint", async () => {
    // GET reaches the MCP handler only after the guards; it answers 405 because the revision removed GET.
    expect(await statusOf(await serve(), "/mcp", { Host: "evil.example" })).toBe(403);
    expect(await statusOf(await serve({}, { httpAllowedHosts: ["mcp.example.com"] }), "/mcp", { Host: "mcp.example.com" })).toBe(405);
  });

  it("lets a reverse proxy forward its public Host when a bearer token is required", async () => {
    const url = await serve({}, { httpBearerToken: "secret" });
    expect(await statusOf(url, "/mcp", { Host: "mcp.example.com" })).toBe(401);
    expect(await statusOf(url, "/mcp", { Host: "mcp.example.com", Authorization: "Bearer secret" })).toBe(405);
    const { client } = await connect(url, modern, { Authorization: "Bearer secret" });
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  });

  it("survives malformed request targets and Host headers", async () => {
    const url = await serve();
    expect(await statusOf(url, "//", {})).toBe(404);
    expect(await statusOf(url, "/nope", { Host: "[" })).toBe(404);
    expect(await statusOf(url, "/healthz", { Host: "[" })).toBe(200);
  });

  it("requires a bearer token on non-loopback binds", async () => {
    await expect(serve({}, { httpBind: "0.0.0.0" })).rejects.toThrow("MCP_HTTP_BEARER_TOKEN");
  });
});
