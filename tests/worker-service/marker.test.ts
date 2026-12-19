import { describe, expect, it, onTestFinished, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { start } from "../../worker-service/src/main";
import { NODE_PIN } from "../../worker-service/src/db";
import { openStore } from "../../worker-service/src/store";
import { seal } from "../../worker-service/src/seal";
import { backup, LocalTarget } from "../../worker-service/src/backup";
import { tempDir } from "./helpers";

// ADR-0165 D3 failure (b): a marker secret must appear in no output of the worker.
describe("no secret in any output", () => {
  it("the keys appear in no log line, health answer, store file or backup; a sealed value in no store file or backup", async () => {
    const t = tempDir();
    onTestFinished(() => t.cleanup());
    const sealingB64 = randomBytes(32).toString("base64");
    const backupB64 = randomBytes(32).toString("base64");
    const marker = Buffer.from("MARKER-" + randomBytes(8).toString("hex"));
    const out: string[] = [];
    const spies = (["log", "error", "warn", "info"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(" ")); }));
    const store = join(t.dir, "w.sqlite");
    const env = { WORKER_SEALING_KEY: sealingB64, WORKER_BACKUP_KEY: backupB64, WORKER_STORE_PATH: store,
                  WORKER_HEALTH_HOST: "127.0.0.1", WORKER_HEALTH_PORT: "0" };
    const w = await start(env, (l) => out.push(l), NODE_PIN);
    const health = await (await fetch(`http://127.0.0.1:${w.port}/health`)).text();
    await w.close();
    const db = openStore(store);
    seal(db, Buffer.from(sealingB64, "base64"), "est-a", "perimeter", 1, marker);
    const target = new LocalTarget(join(t.dir, "bk"));
    const objectKey = backup(db, Buffer.from(backupB64, "base64"), target, 1, t.dir);
    db.close();
    spies.forEach((s) => s.mockRestore());
    const texts = [out.join("\n"), health];
    const blobs = [readFileSync(store), target.get(objectKey)];
    for (const secret of [sealingB64, backupB64, marker.toString()]) {
      for (const text of texts) expect(text.includes(secret)).toBe(false);
      for (const blob of blobs) expect(blob.includes(Buffer.from(secret))).toBe(false);
    }
    for (const raw of [Buffer.from(sealingB64, "base64"), Buffer.from(backupB64, "base64")]) {
      for (const blob of blobs) expect(blob.includes(raw)).toBe(false);
    }
    expect(out.join("\n")).toMatch(/ff-estate-worker started/);
  });

  it("refuses to start when the backup key equals the sealing key", async () => {
    const t = tempDir();
    onTestFinished(() => t.cleanup());
    const k = randomBytes(32).toString("base64");
    await expect(start({ WORKER_SEALING_KEY: k, WORKER_BACKUP_KEY: k, WORKER_STORE_PATH: join(t.dir, "w.sqlite"),
                         WORKER_HEALTH_HOST: "127.0.0.1", WORKER_HEALTH_PORT: "0" }, () => {}, NODE_PIN)).rejects.toThrow(/differ/);
  });
});
