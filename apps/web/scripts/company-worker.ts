import { setTimeout as delay } from "node:timers/promises";
import { createCompanyRepository } from "../src/modules/company-intelligence/infrastructure/repository";
import {
  parseCompanyWorkerConfig,
  runCompanyWorkerBatch,
} from "../src/modules/company-intelligence/worker/company-worker";

const options = new Set(process.argv.slice(2));
if ([...options].some((option) => option !== "--once")) {
  console.error("Usage: pnpm company:worker [--once]");
  process.exit(1);
}
const config = parseCompanyWorkerConfig(process.env);
if (!config.enabled) {
  console.info(
    "Company worker is disabled. Enable COMPANY_WORKER_ENABLED to consume internal publications.",
  );
  process.exit(0);
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const repository = createCompanyRepository(process.env.DATABASE_URL);
let stopping = false;
process.on("SIGINT", () => {
  stopping = true;
});
process.on("SIGTERM", () => {
  stopping = true;
});
try {
  do {
    const result = await runCompanyWorkerBatch({
      repository: repository.jobs,
      now: () => new Date().toISOString(),
      leaseMs: config.leaseMs,
      batchSize: config.batchSize,
      concurrency: config.concurrency,
      shouldStop: () => stopping,
      processJobs: config.fixturesEnabled,
    });
    console.info(
      `Company worker completed ${result.completed} jobs and consumed ${result.publications} publications.`,
    );
    if (options.has("--once") || stopping) break;
    await delay(config.pollMs);
  } while (!stopping);
} catch {
  console.error(
    "Company worker stopped after an infrastructure failure. Restart to resume leased jobs.",
  );
  process.exitCode = 1;
} finally {
  await repository.close();
}
