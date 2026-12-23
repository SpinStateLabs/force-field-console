import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import { freshStore, type MemStore } from "./helpers";
import { createUser, emailKey, EmailTaken } from "../src/lib/users";

const PW = "sufficiently-long-pass";
const legacyKey = (e: string) => "users/" + createHash("sha256").update(e.trim().toLowerCase()).digest("hex");
const PAIRS: Array<[string, string, string]> = [
  ["local part", "jos\u00e9@example.com", "jose\u0301@example.com"],
  ["domain", "user@caf\u00e9.example", "user@cafe\u0301.example"],
];

/** Hold every create-only user write until both registrations have reached it, so both have passed every read. */
function bothReachTheWrite(store: MemStore): void {
  const create = store.setJSONIfNew.bind(store);
  let n = 0;
  let release!: () => void;
  const both = new Promise<void>((r) => (release = r));
  store.setJSONIfNew = async (key, value) => {
    if (key.startsWith("users/") && ++n <= 2) {
      if (n === 2) release();
      await both;
    }
    return create(key, value);
  };
}
const outcome = (rs: PromiseSettledResult<unknown>[]) => ({
  won: rs.filter((r) => r.status === "fulfilled").length,
  taken: rs.filter((r) => r.status === "rejected" && r.reason instanceof EmailTaken).length,
});
const userKeys = async (s: MemStore) => (await s.list({ prefix: "users/" })).blobs.map((b) => b.key);

describe("registrations of one address that differ only in Unicode form", () => {
  let store: MemStore;
  beforeEach(() => { store = freshStore(); process.env.SIGNUP = "open"; });
  afterEach(() => { delete process.env.SIGNUP; });

  for (const [where, nfc, nfd] of PAIRS) {
    it(`${where}: concurrent NFC + NFD, both past the read: exactly one succeeds, one record at the NFC key`, async () => {
      expect(nfc).not.toBe(nfd);
      bothReachTheWrite(store);
      expect(outcome(await Promise.allSettled([createUser(nfc, PW), createUser(nfd, PW)]))).toEqual({ won: 1, taken: 1 });
      expect(await userKeys(store)).toEqual([emailKey(nfc)]);
      expect((await store.list({ prefix: "uid/" })).blobs).toHaveLength(1);
    });
    it(`${where}: sequential, either order: the second is EmailTaken`, async () => {
      await createUser(nfc, PW);
      await expect(createUser(nfd, PW)).rejects.toBeInstanceOf(EmailTaken);
      store = freshStore();
      await createUser(nfd, PW);
      await expect(createUser(nfc, PW)).rejects.toBeInstanceOf(EmailTaken);
      expect(await userKeys(store)).toEqual([emailKey(nfc)]);
    });
    for (const [legacyForm, newForm] of [[nfd, nfc], [nfc, nfd]]) {
      it(`${where}: legacy un-normalised record (${legacyForm === nfd ? "NFD" : "NFC"}) vs new registration of the other form: refused, no second record (sequential and two concurrent)`, async () => {
        const id = "11111111-1111-1111-1111-111111111111";
        await store.setJSON(legacyKey(legacyForm), { id, email: legacyForm.toLowerCase(), pw_hash: bcrypt.hashSync(PW, 4), tier: "sandbox", created_at: "2026-01-01T00:00:00Z", keys: [] });
        await store.setJSON("uid/" + id, { email_key: legacyKey(legacyForm) });
        await expect(createUser(newForm, PW)).rejects.toBeInstanceOf(EmailTaken);
        expect(outcome(await Promise.allSettled([createUser(nfc, PW), createUser(nfd, PW)]))).toEqual({ won: 0, taken: 2 });
        expect(await userKeys(store)).toEqual([legacyKey(legacyForm)]);
      });
    }
  }

  // CURRENT behaviour, recorded on purpose. The lookup tries the as-typed, NFC and NFD spellings. A record written
  // before NFC keys from a MIXED spelling (one part decomposed, another precomposed) is under none of them when the
  // new registration is spelled differently, so the registration succeeds and the address holds two records. The older
  // account still logs in with its own spelling (tests/users.test.ts). Closing the duplicate needs a one-off backfill
  // of stored records; this file does not do one.
  it("a legacy record stored under a mixed form (local part NFD, domain NFC) is not found by a fully NFC registration", async () => {
    const mixed = "jose\u0301@caf\u00e9.example";
    const id = "22222222-2222-2222-2222-222222222222";
    await store.setJSON(legacyKey(mixed), { id, email: mixed, pw_hash: "x", tier: "sandbox", created_at: "2026-01-01T00:00:00Z", keys: [] });
    await store.setJSON("uid/" + id, { email_key: legacyKey(mixed) });
    const u = await createUser("jos\u00e9@caf\u00e9.example", PW);
    expect((await userKeys(store)).sort()).toEqual([legacyKey(mixed), emailKey(mixed)].sort());
    expect(u.email).toBe(mixed.normalize("NFC"));
  });
});
