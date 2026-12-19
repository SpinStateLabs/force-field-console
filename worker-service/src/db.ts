// Loads Node's built-in `node:sqlite` through require: the test bundler (Vite 5) does not know that module name and
// fails to resolve a static import of it. Types still come from the declaration in sqlite.d.ts.
import { createRequire } from "node:module";

const load = createRequire(import.meta.url);
export const { DatabaseSync } = load("node:sqlite") as typeof import("node:sqlite");
export type DatabaseSync = import("node:sqlite").DatabaseSync;
