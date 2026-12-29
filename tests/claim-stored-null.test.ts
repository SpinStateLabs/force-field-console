// A claim record that holds the JSON value `null` is damaged, not absent. The storage library's JSON read answers null
// for both, so this runs through the real library (over a fake storage service), not the in-memory stand-in.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { portalStore, setStoreForTesting } from "../src/lib/store";
import { claimKey, claimSubjectKey, getClaim, getSubjectRecordAudited } from "../src/lib/claimstate";
import { FakeBlobs } from "./fake-blobs";

describe("a stored JSON null through the storage library", () => {
  beforeEach(() => {
    setStoreForTesting(null);
    vi.stubGlobal("fetch", new FakeBlobs().fetch);
    const context = { edgeURL: "http://blobs.test", uncachedEdgeURL: "http://blobs-uncached.test", siteID: "site", token: "t", primaryRegion: "us-east-2", deployID: "dep1" };
    process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify(context)).toString("base64");
    process.env.CONTEXT = "production";
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete process.env.NETLIFY_BLOBS_CONTEXT;
    delete process.env.CONTEXT;
  });

  it("at claims/<uid> is an unreadable marker, not 'no claim'", async () => {
    expect(await getClaim("u1")).toBeNull();
    const store = await portalStore();
    await store.setJSON(claimKey("u1"), null);
    expect(await store.get(claimKey("u1"), { type: "json" })).toBeNull(); // the JSON read cannot tell
    expect(await getClaim("u1")).toMatchObject({ unreadable: true, key: "claims" });
  });

  it("at claim_subject/<uid> is an unreadable record, not 'no record'", async () => {
    expect(await getSubjectRecordAudited("u1")).toBeNull();
    await (await portalStore()).setJSON(claimSubjectKey("u1"), null);
    expect(await getSubjectRecordAudited("u1")).toMatchObject({ unreadable: true, key: "claim_subject" });
  });
});
