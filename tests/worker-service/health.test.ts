import { describe, expect, it } from "vitest";
import { request } from "node:http";
import { checkHealthHost, HEALTH_BODY, startHealth } from "../../worker-service/src/health";

describe("health on the private network only (ADR-0165 D3a, D4a)", () => {
  it("refuses a wildcard or public bind", () => {
    for (const h of [undefined, "", "0.0.0.0", "::", "[::]", "203.0.113.7", "example.com"]) {
      expect(() => checkHealthHost(h)).toThrow();
    }
    for (const h of ["fly-local-6pn", "fdaa:0:1::2", "127.0.0.1"]) expect(checkHealthHost(h)).toBe(h);
  });

  it("answers GET /health with a fixed status and no data; refuses a body (ADR-0165 D4a)", async () => {
    const server = await startHealth("127.0.0.1", 0);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const ok = await fetch(`http://127.0.0.1:${port}/health`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe(HEALTH_BODY);
    expect(HEALTH_BODY).toBe("ok");
    const withBody = await new Promise<number>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, path: "/health", method: "GET",
                          headers: { "content-length": "2" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on("error", reject);
      r.end("{}");
    });
    expect(withBody).toBe(400);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/health`, { method: "POST" })).status).toBe(404);
    await new Promise((r) => server.close(r));
  });
});
