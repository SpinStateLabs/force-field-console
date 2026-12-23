// Child process for store.test.ts: tries to open the store given in argv and prints the outcome.
import { openStore, StoreLocked } from "../../worker-service/src/store";

const path = process.argv[process.argv.length - 1];
try {
  openStore(path).close();
  console.log("OPENED");
} catch (err) {
  console.log(err instanceof StoreLocked ? "LOCKED" : `ERROR ${String(err)}`);
}
