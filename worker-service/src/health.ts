// Health route for Fly's machine check (ADR-0165 D4a). The server binds to one address, WORKER_HEALTH_HOST, which must
// be the machine's private (6PN) address or loopback; a wildcard or public address is refused at start. Loopback is
// accepted for tests and is unreachable from off the machine. The Fly configuration declares no service, so the Fly
// proxy forwards nothing to it, and declares the check under [checks] (fly.toml; config.test.ts). The route accepts no
// body and answers a fixed status with no data (D4a). Whether anything else on the worker's own network can open the
// port is C-W4-16 check (k).

import { createServer, type Server } from "node:http";

const WILDCARD = new Set(["", "0.0.0.0", "::", "[::]", "*"]);

export function checkHealthHost(host: string | undefined): string {
  const h = (host ?? "").trim();
  if (WILDCARD.has(h)) throw new Error("WORKER_HEALTH_HOST must be the machine's private address, not a wildcard");
  const privateish = h === "fly-local-6pn" || h === "127.0.0.1" || h === "::1" || /^fdaa:/i.test(h);
  if (!privateish) throw new Error("WORKER_HEALTH_HOST must be fly-local-6pn, an fdaa: address, or loopback in tests");
  return h;
}

export const HEALTH_BODY = "ok";

export function startHealth(host: string | undefined, port: number): Promise<Server> {
  const bind = checkHealthHost(host);
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/health") {
      res.writeHead(404).end();
      return;
    }
    const length = Number(req.headers["content-length"] ?? "0");
    if (length !== 0 || req.headers["transfer-encoding"] !== undefined) {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end(HEALTH_BODY);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bind, () => resolve(server));
  });
}
