// Prints the counts of src/lib/legacy-counts.ts for the store this process can open. READ ONLY, no personal data.
// Run by the deployer against the live store (needs the Netlify blob environment), e.g.:
//   npx vite-node scripts/legacy-counts.ts
import { portalStore } from "../src/lib/store";
import { countLegacy } from "../src/lib/legacy-counts";

const kv = await portalStore();
// Hand the counter only the two read methods: it cannot write even by mistake.
console.log(JSON.stringify(await countLegacy({ get: kv.get.bind(kv), list: kv.list.bind(kv) }), null, 2));
