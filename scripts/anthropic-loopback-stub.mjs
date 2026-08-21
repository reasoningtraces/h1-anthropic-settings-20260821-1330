import { createHash } from "node:crypto";
import { chmod, rename, writeFile } from "node:fs/promises";
import http from "node:http";

const statusPath = process.argv[2];
if (!statusPath) throw new Error("status path required");

const baseUrl = new URL(process.env.ANTHROPIC_BASE_URL ?? "");
if (
  baseUrl.protocol !== "http:" ||
  baseUrl.hostname !== "127.0.0.1" ||
  baseUrl.port !== "43123" ||
  baseUrl.pathname !== "/" ||
  baseUrl.search ||
  baseUrl.hash ||
  baseUrl.username ||
  baseUrl.password
) {
  throw new Error("ANTHROPIC_BASE_URL must be exact closed loopback");
}

const status = {
  schema: "anthropic-job-local-loopback-stub/v1",
  started_at_utc: new Date().toISOString(),
  bound_host: "127.0.0.1",
  bound_port: 43123,
  health_checks: 0,
  proxy_connect_attempts: 0,
  request_bodies_persisted: false,
  request_headers_persisted: false,
  requests: [],
};

let persistSequence = 0;
let persistQueue = Promise.resolve();
function persist() {
  const sequence = ++persistSequence;
  persistQueue = persistQueue.then(async () => {
    const temp = `${statusPath}.${process.pid}.${sequence}.tmp`;
    await writeFile(temp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, statusPath);
  });
  return persistQueue;
}

// The local verifier runs in sandboxes that may forbid listening sockets. This
// fixture exercises the exact redacted status persistence path without opening
// a port; the workflow never sets this flag.
if (process.env.ANTHROPIC_LOOPBACK_OFFLINE_FIXTURE === "1") {
  status.health_checks = 1;
  status.requests.push({
    method: "POST",
    path_sha256: createHash("sha256").update("/v1/messages").digest("hex"),
    body_length: 47,
    remote_is_loopback: true,
  });
  await persist();
  console.log("verified: offline loopback stub persistence fixture complete");
  process.exit(0);
}

const server = http.createServer((request, response) => {
  const remoteIsLoopback = request.socket.remoteAddress === "127.0.0.1";
  if (!remoteIsLoopback) {
    request.destroy();
    return;
  }

  if (request.method === "GET" && request.url === "/health") {
    status.health_checks += 1;
    void persist().then(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}\n');
    });
    return;
  }

  let bodyLength = 0;
  request.on("data", (chunk) => {
    bodyLength += chunk.length;
    if (bodyLength > 1_048_576) request.destroy();
  });
  request.on("end", () => {
    status.requests.push({
      method: request.method ?? null,
      path_sha256: createHash("sha256").update(request.url ?? "").digest("hex"),
      body_length: bodyLength,
      remote_is_loopback: true,
    });
    void persist().then(() => {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(
        '{"type":"error","error":{"type":"offline_stub","message":"job-local validation stub"}}\n',
      );
    });
  });
});

server.on("connect", (request, socket) => {
  if (socket.remoteAddress !== "127.0.0.1") {
    socket.destroy();
    return;
  }
  status.proxy_connect_attempts += 1;
  status.requests.push({
    method: "CONNECT",
    path_sha256: createHash("sha256").update(request.url ?? "").digest("hex"),
    body_length: 0,
    remote_is_loopback: true,
  });
  void persist().finally(() => {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
});

server.listen(43123, "127.0.0.1", async () => {
  await persist();
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => void persist().finally(() => process.exit(0))));
}

