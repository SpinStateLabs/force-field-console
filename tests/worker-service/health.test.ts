import { describe, expect, it } from "vitest";
import { checkHealthHost, startHealth } from "../../worker-service/src/health";

describe("health on the private network only (ADR-0165 D3a, D4a)", () => {
  it("refuses a wildcard or public bind", () => {
    for (const h of [undefined, "", "0.0.0.0", "::", "[::]", "203.0.113.7", "example.com"]) {
      expect(() => checkHealthHost(h)).toThrow();
    }
    for (const h of ["fly-local-6pn", "fdaa:0:1::2", "127.0.0.1"]) expect(checkHealthHost(h)).toBe(h);
  });

  it("answers GET /health with the store sequence and nothing else", async () => {
    const server = await startHealth("127.0.0.1", 0, () => 7);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const ok = await fetch(`http://127.0.0.1:${port}/health`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: "ok", store_seq: 7 });
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/health`, { method: "POST" })).status).toBe(404);
    await new Promise((r) => server.close(r));
  });
});
