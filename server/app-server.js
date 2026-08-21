import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CanvasNotFoundError,
  CanvasStore,
  CanvasVersionConflictError,
} from "./database/canvas-store.js";
import { AgentSessionService } from "./agent-session-service.js";
import { MyScriptRecognitionService } from "./myscript-recognition-service.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const publicRoots = [resolve(projectRoot, "demo"), resolve(projectRoot, "dist")];
// Browser-test support is an exact-file exception, not a project-directory mount.
const publicFiles = new Set([resolve(projectRoot, "test/browser/browser-test-utils.js")]);
const databasePath = process.env.CANVAS_DB_PATH ?? resolve(projectRoot, "data/canvases.sqlite");
if (databasePath !== ":memory:") {
  mkdirSync(dirname(databasePath), { recursive: true });
}
const store = new CanvasStore(databasePath);
const agentSessions = new AgentSessionService();
const inkRecognition = new MyScriptRecognitionService({
  applicationKey: process.env.MYSCRIPT_APPLICATION_KEY,
  hmacKey: process.env.MYSCRIPT_HMAC_KEY,
  apiUrl: process.env.MYSCRIPT_API_URL,
  language: process.env.MYSCRIPT_LANGUAGE,
  inputDpi: process.env.MYSCRIPT_INPUT_DPI,
  timeoutMs: process.env.MYSCRIPT_TIMEOUT_MS,
});
const port = Number(process.env.PORT ?? 4173);
const apiRoutes = [
  {
    method: "POST",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)\/recognitions$/,
    handle: async ({ params, readBody, signal, token }) => {
      agentSessions.authorizeOwnerOperation(params.sessionId, token);
      return [200, await inkRecognition.recognize(await readBody(), { signal })];
    },
  },
  {
    method: "POST",
    path: /^\/api\/v1\/agent-sessions$/,
    handle: async ({ readBody }) => {
      const { canvasId } = await readBody();
      return [201, agentSessions.createSession({
        canvasId,
        baseUrl: `http://127.0.0.1:${port}`,
      })];
    },
  },
  {
    method: "POST",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)\/claim-requests$/,
    handle: async ({ params, readBody, signal }) => {
      const { identity } = await readBody();
      return [200, await agentSessions.requestClaim(params.sessionId, identity, { signal })];
    },
  },
  {
    method: "POST",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)\/claim-requests\/approve$/,
    handle: ({ params, token }) => [200, agentSessions.approveClaim(params.sessionId, token)],
  },
  {
    method: "POST",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)\/claim-requests\/reject$/,
    handle: ({ params, token }) => [200, agentSessions.rejectClaim(params.sessionId, token)],
  },
  {
    method: "GET",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)$/,
    handle: ({ params, token }) => [200, agentSessions.getSession(params.sessionId, token)],
  },
  {
    method: "GET",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)\/events$/,
    handle: async ({ params, signal, token, url }) => [200, await agentSessions.getEvents(params.sessionId, token, {
      cursor: url.searchParams.get("cursor") ?? 0,
      signal,
      waitMs: url.searchParams.get("wait") ?? 25_000,
    })],
  },
  {
    method: "POST",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)\/events\/batch$/,
    handle: async ({ params, readBody, token }) => {
      const { messages } = await readBody();
      return [201, agentSessions.publishBatch(params.sessionId, token, messages)];
    },
  },
  {
    method: "POST",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)\/events$/,
    handle: async ({ params, readBody, token }) => [
      201,
      agentSessions.publish(params.sessionId, token, await readBody()),
    ],
  },
  {
    method: "POST",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)\/captures$/,
    handle: async ({ params, readBinaryBody, request, token }) => [
      201,
      agentSessions.addCapture(params.sessionId, token, {
        bytes: await readBinaryBody(),
        contentType: request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase(),
      }),
    ],
  },
  {
    method: "GET",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)\/captures\/(?<captureId>[^/]+)$/,
    handle: ({ params, token }) => [
      200,
      { binary: agentSessions.getCapture(params.sessionId, params.captureId, token) },
    ],
  },
  {
    method: "POST",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)\/disconnect$/,
    handle: ({ params, token }) => [200, agentSessions.disconnect(params.sessionId, token)],
  },
  {
    method: "DELETE",
    path: /^\/api\/v1\/agent-sessions\/(?<sessionId>[^/]+)$/,
    handle: ({ params, token }) => {
      agentSessions.revoke(params.sessionId, token);
      return [204];
    },
  },
  {
    method: "GET",
    path: /^\/api\/canvases$/,
    handle: () => [200, { canvases: store.listCanvases() }],
  },
  {
    method: "POST",
    path: /^\/api\/canvases\/save$/,
    handle: async ({ readBody }) => {
      const body = await readBody();
      const canvas = store.saveCanvas({
        id: body.id,
        title: body.title,
        expectedVersion: body.expectedVersion,
        document: body.document,
      });
      return [body.expectedVersion === undefined ? 201 : 200, { canvas }];
    },
  },
  {
    method: "GET",
    path: /^\/api\/canvases\/(?<id>[^/]+)\/versions$/,
    handle: ({ params }) => [200, { versions: store.listVersions(params.id) }],
  },
  {
    method: "GET",
    path: /^\/api\/canvases\/(?<id>[^/]+)$/,
    handle: ({ params, url }) => {
      const versionValue = url.searchParams.get("version");
      const version = versionValue === null ? undefined : Number(versionValue);
      return [200, store.getCanvas(params.id, version)];
    },
  },
];

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    const isApi = url.pathname.startsWith("/api/");
    // An agent bearer token is scoped to its own session endpoints and nothing else.
    if (!url.pathname.startsWith("/api/v1/agent-sessions") &&
      agentSessions.isSessionToken(bearerToken(request))) {
      sendJson(response, 403, {
        error: isApi
          ? "Agent sessions cannot access canvas persistence APIs"
          : "Agent sessions cannot access server files",
      });
      return;
    }
    if (isApi) {
      await handleApi(request, response, url);
      return;
    }
    serveFile(request, response, url.pathname);
  } catch (error) {
    handleError(response, error);
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Catvas app: http://127.0.0.1:${port}/canvas/`);
  console.log(`Database: ${databasePath}`);
  console.log(inkRecognition.configured
    ? "MyScript recognition: enabled"
    : "MyScript recognition: disabled (set MYSCRIPT_APPLICATION_KEY and MYSCRIPT_HMAC_KEY)");
});

function shutdown() {
  agentSessions.close();
  server.close(() => {
    store.close();
    process.exit(0);
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

async function handleApi(request, response, url) {
  const match = matchApiRoute(request.method, url.pathname);
  if (match === undefined) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  const [statusCode, body] = await match.route.handle({
    params: match.params,
    readBody: () => readJsonBody(request),
    readBinaryBody: () => readBinaryBody(request),
    request,
    signal: responseAbortSignal(response),
    token: bearerToken(request),
    url,
  });
  sendApiResponse(response, statusCode, body);
}

function matchApiRoute(method, pathname) {
  for (const route of apiRoutes) {
    if (route.method !== method) continue;
    const match = route.path.exec(pathname);
    if (match === null) continue;
    const params = Object.fromEntries(
      Object.entries(match.groups ?? {}).map(([name, value]) => [name, decodeURIComponent(value)]),
    );
    return { route, params };
  }
  return undefined;
}

function sendApiResponse(response, statusCode, body) {
  if (body === undefined) {
    response.writeHead(statusCode);
    response.end();
    return;
  }
  if (body?.binary !== undefined) {
    response.writeHead(statusCode, {
      "Content-Type": body.binary.contentType,
      "Content-Length": body.binary.bytes.length,
      "Cache-Control": "private, no-store",
    });
    response.end(body.binary.bytes);
    return;
  }
  sendJson(response, statusCode, body);
}

function responseAbortSignal(response) {
  const controller = new AbortController();
  response.once("close", () => {
    if (!response.writableEnded) controller.abort();
  });
  return controller.signal;
}

function serveFile(request, response, pathname) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, { error: "Method not allowed" });
    return;
  }
  if (pathname === "/" || pathname === "/demo" || pathname === "/demo/") {
    response.writeHead(302, { Location: "/canvas/" });
    response.end();
    return;
  }
  const route = publicRoute(pathname);
  let filePath = resolve(projectRoot, `.${route}`);
  if (!isPublicPath(filePath)) {
    sendJson(response, 403, { error: "Forbidden" });
    return;
  }
  if (existsSync(filePath) && statSync(filePath).isDirectory()) {
    filePath = resolve(filePath, "index.html");
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }

  response.writeHead(200, {
    "Content-Type": contentType(filePath),
    "Cache-Control": "no-store",
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  createReadStream(filePath).pipe(response);
}

function publicRoute(pathname) {
  if (pathname === "/canvas" || pathname === "/canvas/" || /^\/canvas\/[^/]+\/?$/.test(pathname)) {
    return "/demo/index.html";
  }
  if (pathname.startsWith("/canvas/assets/") ||
    pathname.startsWith("/canvas/scripts/") ||
    pathname.startsWith("/canvas/styles/")) {
    return `/demo${pathname.slice("/canvas".length)}`;
  }
  return pathname;
}

function isPublicPath(filePath) {
  return publicFiles.has(filePath) ||
    publicRoots.some((root) => filePath === root || filePath.startsWith(`${root}${sep}`));
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) {
      throw Object.assign(new Error("Request is too large"), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON"), { statusCode: 400 });
  }
}

async function readBinaryBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8 * 1_024 * 1_024) {
      throw Object.assign(new Error("Request is too large"), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function handleError(response, error) {
  if (error instanceof CanvasNotFoundError) {
    sendJson(response, 404, { error: error.message });
    return;
  }
  if (error instanceof CanvasVersionConflictError) {
    sendJson(response, 409, {
      error: error.message,
      currentVersion: error.actualVersion,
    });
    return;
  }
  if (error instanceof TypeError || error instanceof RangeError || error?.name === "DocumentValidationError") {
    sendJson(response, 400, { error: error.message });
    return;
  }
  const statusCode = Number(error?.statusCode) || 500;
  if (statusCode === 500) console.error(error);
  sendJson(response, statusCode, {
    error: statusCode === 500 ? "Internal server error" : error.message,
    code: error?.code,
    ...error?.details,
  });
}

function bearerToken(request) {
  const match = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "");
  return match?.[1];
}

function sendJson(response, statusCode, value) {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.end();
    return;
  }
  response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

function contentType(filePath) {
  return ({
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".woff2": "font/woff2",
  })[extname(filePath)] ?? "application/octet-stream";
}
