import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { MAX_HTTP_BODY_BYTES } from "./limits.js";
import { createBuoyActorMcpServer } from "./mcp-server.js";

export const READINESS_HEADER = "x-apify-container-server-readiness-probe";

export interface StartedServer {
  port: number;
  close: () => Promise<void>;
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export class PayloadTooLargeError extends HttpError {
  constructor(message = `Request body exceeds ${MAX_HTTP_BODY_BYTES} bytes`) {
    super(413, message);
    this.name = "PayloadTooLargeError";
  }
}

/**
 * Pay-Per-Event dedupe IDs are generated on the server. Client-supplied
 * `x-actor-request-id` is ignored because it is not verified as Apify-injected.
 * Apify Standby may forward tracing headers; billing uses this server ID.
 */
export function createServerRequestId(): string {
  return randomUUID();
}

function headerValue(
  value: string | string[] | undefined,
): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function validateHostHeader(hostHeader: string | undefined): string {
  const host = hostHeader?.trim();
  if (!host) return "localhost";
  if (host.length > 253 || /[\s\/\\?#@]/.test(host) || host.includes("..")) {
    throw new HttpError(400, "Malformed Host header");
  }
  try {
    const parsed = new URL(`http://${host}`);
    if (!parsed.hostname) throw new Error("missing hostname");
    return host;
  } catch {
    throw new HttpError(400, "Malformed Host header");
  }
}

export function validateOriginHeader(
  originHeader: string | undefined,
  host: string,
): void {
  if (!originHeader) return;
  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    throw new HttpError(400, "Malformed Origin header");
  }
  if (origin.protocol !== "http:" && origin.protocol !== "https:") {
    throw new HttpError(400, "Malformed Origin header");
  }
  if (origin.host !== host) {
    throw new HttpError(403, "Origin is not allowed");
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const declared = Number(headerValue(req.headers["content-length"]));
  if (Number.isFinite(declared) && declared > MAX_HTTP_BODY_BYTES) {
    throw new PayloadTooLargeError();
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > MAX_HTTP_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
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
  const server = createBuoyActorMcpServer({ requestId: createServerRequestId() });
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
        const requestHost = validateHostHeader(headerValue(req.headers.host));
        validateOriginHeader(headerValue(req.headers.origin), requestHost);
        const url = new URL(req.url ?? "/", `http://${requestHost}`);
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
          const status = error instanceof HttpError ? error.status : 500;
          sendJson(res, status, {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (error instanceof PayloadTooLargeError) {
          req.destroy();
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
