// An in-memory stand-in for the storage service behind @netlify/blobs: the edge route and the API route that hands
// out signed addresses. It can fail conditional writes on request.
export class FakeBlobs {
  private records = new Map<string, { body: string; etag: string }>();
  private clock = 0;
  conditionalCalls = 0;
  /** Every conditional write is answered like this and applies nothing. */
  failConditional: number | "network" | null = null;
  /** The next conditional write only is answered with this status and applies nothing. */
  failNextConditional: number | null = null;
  /** The next conditional write is applied, then answered 500. */
  loseNextAnswer = false;
  /** Every delete is answered like this and removes nothing. */
  failDelete: number | null = null;

  fetch = async (input: any, init: any = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = String(init.method ?? "GET").toUpperCase();
    // API route: a request for a signed address.
    if (url.host === "api.test" && (method === "PUT" || method === "GET")) {
      return Response.json({ url: "http://signed.test" + url.pathname.replace("/api/v1/blobs", "") });
    }
    const path = url.pathname.replace(/^\/region:[^/]+/, "").replace("/api/v1/blobs", "");
    const key = decodeURIComponent(path);
    const headers = new Headers(init.headers);
    if (method === "GET" && url.searchParams.has("prefix")) {
      const prefix = key + "/" + url.searchParams.get("prefix");
      const blobs = [...this.records.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ key: k.slice(key.length + 1), etag: this.records.get(k)!.etag }));
      return Response.json({ blobs, directories: [] });
    }
    const current = this.records.get(key);
    if (method === "GET") {
      return current ? new Response(current.body, { status: 200, headers: { etag: current.etag } }) : new Response(null, { status: 404 });
    }
    if (method === "DELETE") {
      if (this.failDelete !== null) return new Response(null, { status: this.failDelete });
      this.records.delete(key);
      return new Response(null, { status: 204 });
    }
    const ifMatch = headers.get("if-match");
    const ifNoneMatch = headers.get("if-none-match");
    const conditional = ifMatch !== null || ifNoneMatch !== null;
    let lose = false;
    if (conditional) {
      this.conditionalCalls++;
      if (this.failConditional === "network") throw new TypeError("fetch failed");
      if (this.failConditional !== null) return new Response(null, { status: this.failConditional });
      if (this.failNextConditional !== null) {
        const status = this.failNextConditional;
        this.failNextConditional = null;
        return new Response(null, { status });
      }
      if ((ifNoneMatch === "*" && current) || (ifMatch !== null && current?.etag !== ifMatch)) return new Response(null, { status: 412 });
      lose = this.loseNextAnswer;
      this.loseNextAnswer = false;
    }
    const etag = `"${++this.clock}"`;
    this.records.set(key, { body: String(init.body), etag });
    return new Response(null, { status: lose ? 500 : 200, headers: lose ? {} : { etag } });
  };
}
