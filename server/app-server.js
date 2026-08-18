import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CanvasNotFoundError,
  CanvasStore,
  CanvasVersionConflictError,
} from "./database/canvas-store.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const databasePath = process.env.CANVAS_DB_PATH ?? resolve(projectRoot, "data/canvases.sqlite");
if (databasePath !== ":memory:") {
  mkdirSync(dirname(databasePath), { recursive: true });
}
const store = new CanvasStore(databasePath);
const port = Number(process.env.PORT ?? 4173);

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      await handleApi(request, response, url);
      return;
    }
    serveFile(request, response, url.pathname);
  } catch (error) {
    handleError(response, error);
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Canvas app: http://127.0.0.1:${port}/demo/`);
  console.log(`Database: ${databasePath}`);
});

function shutdown() {
  server.close(() => {
    store.close();
    process.exit(0);
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

async function handleApi(request, response, url) {
  if (request.method === "GET" && url.pathname === "/api/canvases") {
    sendJson(response, 200, { canvases: store.listCanvases() });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/canvases/save") {
    const body = await readJsonBody(request);
    const canvas = store.saveCanvas({
      id: body.id,
      title: body.title,
      expectedVersion: body.expectedVersion,
      document: body.document,
    });
    sendJson(response, body.id ? 200 : 201, { canvas });
    return;
  }

  const versionsMatch = /^\/api\/canvases\/([^/]+)\/versions$/.exec(url.pathname);
  if (request.method === "GET" && versionsMatch !== null) {
    const id = decodeURIComponent(versionsMatch[1]);
    sendJson(response, 200, { versions: store.listVersions(id) });
    return;
  }

  const canvasMatch = /^\/api\/canvases\/([^/]+)$/.exec(url.pathname);
  if (request.method === "GET" && canvasMatch !== null) {
    const id = decodeURIComponent(canvasMatch[1]);
    const versionValue = url.searchParams.get("version");
    const version = versionValue === null ? undefined : Number(versionValue);
    sendJson(response, 200, store.getCanvas(id, version));
    return;
  }

  sendJson(response, 404, { error: "Not found" });
}

function serveFile(request, response, pathname) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, { error: "Method not allowed" });
    return;
  }
  const route = pathname === "/" ? "/demo/" : pathname;
  let filePath = resolve(projectRoot, `.${route}`);
  if (filePath !== projectRoot && !filePath.startsWith(`${projectRoot}${sep}`)) {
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
  console.error(error);
  sendJson(response, statusCode, { error: statusCode === 500 ? "Internal server error" : error.message });
}

function sendJson(response, statusCode, value) {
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
    ".txt": "text/plain; charset=utf-8",
    ".woff2": "font/woff2",
  })[extname(filePath)] ?? "application/octet-stream";
}
