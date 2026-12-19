// The part of Node's built-in, experimental `node:sqlite` that the worker uses (on the pinned Node, src/db.ts NODE_PIN). The repository pins
// @types/node 20, which has no declaration for it; this file declares only what is called, so a wrong call still fails
// the type check. Remove it when @types/node is raised to 22.
declare module "node:sqlite" {
  type Value = null | number | bigint | string | Uint8Array;
  export class StatementSync {
    run(...params: Value[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: Value[]): Record<string, Value> | undefined;
    all(...params: Value[]): Record<string, Value>[];
  }
  export class DatabaseSync {
    constructor(path: string, options?: { open?: boolean; readOnly?: boolean });
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}
