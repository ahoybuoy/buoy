import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createBuoyActorMcpServer } from "./mcp-server.js";

export const READINESS_HEADER = "x-apify-container-server-readiness-probe";

export interface StartedServer {
  port: number;
  close: () => Promise<void>;
}

function requestIdFrom(req: IncomingMessage): string | undefined {
  const value = req.headers["x-actor-request-id"];
  return Array.isArray(value) ? value[0] : value;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return undefined;
  return JSON.parse(raw) as unknown;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(body);
}

async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const server = createBuoyActorMcpServer({ requestId: requestIdFrom(req) });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  const parsedBody =
    req.method === "POST" ? await readJsonBody(req) : undefined;
  await transport.handleRequest(req, res, parsedBody);
}

export async function startHttpServer(options: {
  port: number;
  host?: string;
}): Promise<StartedServer> {
  const host = options.host ?? "0.0.0.0";
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(
          req.url ?? "/",
          `http://${req.headers.host ?? "localhost"}`,
        );
        if (req.headers[READINESS_HEADER]) {
          sendText(res, 200, "ready");
          return;
        }
        if (
          req.method === "GET" &&
          (url.pathname === "/" || url.pathname === "/health")
        ) {
          sendJson(res, 200, {
            status: "ok",
            server: "buoy-design-drift",
            mcp: "/mcp",
            health: "/health",
          });
          return;
        }
        if (url.pathname === "/mcp") {
          await handleMcp(req, res);
          return;
        }
        sendJson(res, 404, { error: "Not found" });
      } catch (error) {
        if (!res.headersSent) {
          sendJson(res, 500, {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => resolve());
  });

  const address = server.address();
  const port =
    typeof address === "object" && address ? address.port : options.port;
  return {
    port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

export function resolveListenPort(): number {
  const raw =
    process.env.ACTOR_WEB_SERVER_PORT ||
    process.env.ACTOR_STANDBY_PORT ||
    process.env.PORT ||
    "4321";
  const port = Number(raw);
  return Number.isFinite(port) && port > 0 ? port : 4321;
}

export function isStandbyMode(): boolean {
  return (
    process.env.APIFY_META_ORIGIN === "STANDBY" ||
    process.env.BUOY_ACTOR_SERVER === "1" ||
    process.env.ACTOR_STANDBY === "1"
  );
}
