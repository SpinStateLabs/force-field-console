// Health route reachable only on the worker's own private network (ADR-0165 D3a, D4a). The server binds to one
// address that must be the machine's private (6PN) address, given as WORKER_HEALTH_HOST; a wildcard or loopback-free
// public bind is refused at start. The Fly configuration declares no service, so the Fly proxy forwards nothing to
// it (fly.toml; tests/worker-service/config.test.ts). The answer carries the store sequence and nothing secret.

import { createServer, type Server } from "node:http";

const WILDCARD = new Set(["", "0.0.0.0", "::", "[::]", "*"]);

export function checkHealthHost(host: string | undefined): string {
  const h = (host ?? "").trim();
  if (WILDCARD.has(h)) throw new Error("WORKER_HEALTH_HOST must be the machine's private address, not a wildcard");
  const privateish = h === "fly-local-6pn" || h === "127.0.0.1" || h === "::1" || /^fdaa:/i.test(h);
  if (!privateish) throw new Error("WORKER_HEALTH_HOST must be fly-local-6pn, an fdaa: address, or loopback in tests");
  return h;
}

export function startHealth(host: string | undefined, port: number, seq: () => number): Promise<Server> {
  const bind = checkHealthHost(host);
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/health") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ status: "ok", store_seq: seq() }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bind, () => resolve(server));
  });
}
