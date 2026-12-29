import { describe, it, expect, beforeEach } from "vitest";
import { freshStore } from "./helpers";
import { createUser, saveUser } from "../src/lib/users";
import { issueKey, revokeKey } from "../src/lib/keys";
import { queueEstate } from "../src/lib/estates";
import { portalStore } from "../src/lib/store";
import { countLegacy } from "../src/lib/legacy-counts";

describe("legacy counts (machine count before the change)", () => {
  beforeEach(() => {
    freshStore();
  });

  it("counts legacy, paid, estate-secret, paid-without-key and claim states; read-only; no personal data in the output", async () => {
    const a = await createUser("a@example.test", "correct horse battery"); // free, a key
    await issueKey(a, "k");
    const b = await createUser("b@example.test", "correct horse battery"); // paid, estate, a key
    b.tier = "operator";
    await saveUser(b);
    await issueKey(b, "k");
    await queueEstate(b);
    const c = await createUser("c@example.test", "correct horse battery"); // paid, its only key revoked
    c.tier = "sovereign";
    const k = await issueKey(c, "k");
    await revokeKey(c, k.ref.hash);
    await saveUser(c);
    const d = await createUser("d@example.test", "correct horse battery"); // claimed
    const store = await portalStore();
    await store.setJSON("released_estates/" + d.id + "/2026-01-01T00-00-00Z", { user_id: d.id }); // a released estate: its secret may outlive the record
    await store.setJSON("claims/" + d.id, { status: "done", subject_hash: "a".repeat(64) });
    await store.setJSON("claims/" + a.id, { status: "pending", subject_hash: "b".repeat(64) });

    const writes: string[] = [];
    const readOnly = {
      get: store.get.bind(store),
      list: store.list.bind(store),
      setJSON: async (k: string) => void writes.push(k),
      delete: async (k: string) => void writes.push(k),
    };
    const counts = await countLegacy(readOnly);
    expect(counts).toEqual({
      legacy_accounts: 4,
      paid_accounts: 2,
      accounts_with_estate_secrets: 2,
      paid_with_estate_secrets: 1,
      paid_without_live_key: 1,
      claimed_accounts: 1,
      pending_claims: 1,
      unreadable_claims: 0,
    });
    expect(writes).toEqual([]);
    const text = JSON.stringify(counts);
    expect(text).not.toMatch(/@|example|[0-9a-f]{32}/);
    expect(Object.values(counts).every((v) => Number.isInteger(v))).toBe(true);
  });

  it("counts an empty store as zeros", async () => {
    expect((await countLegacy(await portalStore())).legacy_accounts).toBe(0);
  });
});
