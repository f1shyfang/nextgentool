import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { env } from "@repo/env/server";
import { knowledgeStorage } from "../src/lib/private-storage";
import { createSourceProcessor } from "../src/modules/knowledge-search/application/process-source";
import { ClamAvScanner } from "../src/modules/knowledge-search/infrastructure/clamav-scanner";
import { DrizzleIngestionStore } from "../src/modules/knowledge-search/infrastructure/ingestion-store";
import { IsolatedTextExtractor } from "../src/modules/knowledge-search/infrastructure/text-extractor";

const options = new Set(process.argv.slice(2));
if (
  [...options].some((option) => !["--once", "--drain"].includes(option)) ||
  (options.has("--once") && options.has("--drain"))
) {
  console.error("Usage: pnpm knowledge:worker [--once | --drain]");
  process.exit(1);
}
const processor = createSourceProcessor({
  store: new DrizzleIngestionStore(),
  blobs: knowledgeStorage(),
  scanner: new ClamAvScanner({ host: env.CLAMAV_HOST, port: env.CLAMAV_PORT }),
  extractor: new IsolatedTextExtractor(),
  hash: (value) => createHash("sha256").update(value).digest("hex"),
});
let stopping = false;
process.on("SIGINT", () => {
  stopping = true;
});
process.on("SIGTERM", () => {
  stopping = true;
});
let handled = 0;
try {
  do {
    const found = await processor.processNext();
    if (found) handled++;
    if (options.has("--once") || (!found && options.has("--drain"))) break;
    if (!found && !stopping) await delay(2000);
  } while (!stopping);
  console.info(`Knowledge worker finished (${handled} job attempts handled).`);
  process.exitCode = 0;
} catch {
  console.error(
    "Knowledge worker stopped after an infrastructure failure. Restart it to resume leased jobs.",
  );
  process.exitCode = 1;
}
// The dedicated worker owns its connection pool; short runs must not linger.
process.exit(process.exitCode ?? 0);
