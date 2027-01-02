// The operator's count of who would lose access, against an in-memory store.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { freshStore, readyEstate, type MemStore } from "./helpers";
import { record, testConfig } from "./entitlement-helpers";
import { countImpact, runEntitlementImpact, UsageError } from "../src/lib/entitlement-impact";
import { acceptRecord, parseEntitlementConfig } from "../src/lib/entitlement-store";
import { createUser, getUserById, saveUser } from "../src/lib/users";
import { issueKey } from "../src/lib/keys";

const cfg = parseEntitlementConfig(testConfig())!;
let store: MemStore;

beforeEach(async () => {
  store = freshStore();
  const free = await createUser("a@example.test", "sufficiently-long-pass");
  await issueKey(free, "k");
  const paid = await createUser("b@example.test", "sufficiently-long-pass");
  paid.tier = "operator";
  paid.billing = { customer_id: "c", subscription_id: "s", status: "active", price_id: "p", tier: "operator", current_period_end: null, updated_at: new Date().toISOString(), livemode: true };
  await saveUser(paid);
  await issueKey(paid, "k");
  await readyEstate((await getUserById(paid.id))!);
  const held = await createUser("c@example.test", "sufficiently-long-pass");
  await acceptRecord(cfg, held.id, record(held.id, { status: "hold" }));
  const granted = await createUser("d@example.test", "sufficiently-long-pass");
  await acceptRecord(cfg, granted.id, record(granted.id));
});

const readOnly = (writes: string[]) => ({
  get: store.get.bind(store),
  list: store.list.bind(store),
  setJSON: async (k: string) => void writes.push(k),
  delete: async (k: string) => void writes.push(k),
});

describe("who would lose access", () => {
  it("verifies records when there is a configuration; writes nothing; counts only", async () => {
    const writes: string[] = [];
    const out = await countImpact(readOnly(writes), cfg);
    expect(out).toMatchObject({ checked: "standing", accounts: 4, would_lose_access: 3, would_lose_access_with_live_key: 2 });
    expect(out.rows).toEqual([
      { tier: "operator", billing: "active", record: "none", accounts: 1, with_live_key: 1, with_estate: 1 },
      { tier: "sandbox", billing: "none", record: "entitled", accounts: 1, with_live_key: 0, with_estate: 0 },
      { tier: "sandbox", billing: "none", record: "hold", accounts: 1, with_live_key: 0, with_estate: 0 },
      { tier: "sandbox", billing: "none", record: "none", accounts: 1, with_live_key: 1, with_estate: 0 },
    ]);
    expect(writes).toEqual([]);
    expect(JSON.stringify(out)).not.toMatch(/@|example|[0-9a-f]{16}/);
  });

  it("counts presence only without one, which is the least that would be refused", async () => {
    expect(await countImpact(store, null)).toMatchObject({ checked: "presence", accounts: 4, would_lose_access: 2 });
  });
});

describe("the command", () => {
  const io = (context: string | undefined, scope: "site" | "deploy", open = vi.fn(async () => store)) => ({ context, scope, open, config: () => cfg });

  it.each<[string | undefined, "site" | "deploy"]>([[undefined, "deploy"], [undefined, "site"], ["deploy-preview", "deploy"], ["production", "deploy"]])(
    "refuses without opening the store (CONTEXT=%j, %s store)",
    async (context, scope) => {
      const open = vi.fn(async () => store);
      await expect(runEntitlementImpact([], io(context, scope, open))).rejects.toThrow(UsageError);
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("refuses an argument it does not know, and runs on production", async () => {
    await expect(runEntitlementImpact(["--apply"], io("production", "site"))).rejects.toThrow(UsageError);
    await expect(runEntitlementImpact(["all"], io("production", "site"))).rejects.toThrow(UsageError);
    expect(await runEntitlementImpact([], io("production", "site"))).toMatchObject({ accounts: 4 });
  });
});
