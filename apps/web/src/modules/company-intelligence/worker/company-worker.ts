import { z } from "zod";
import type { DurableJobsRepository } from "../domain/jobs-types";

const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");
const bounded = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);
export function parseCompanyWorkerConfig(
  input: Record<string, string | undefined>,
) {
  const raw = z
    .object({
      COMPANY_WORKER_ENABLED: flag,
      COMPANY_FIXTURE_JOBS_ENABLED: flag,
      COMPANY_WORKER_LEASE_MS: bounded(30_000, 5_000, 300_000),
      COMPANY_WORKER_POLL_MS: bounded(2000, 100, 60_000),
      COMPANY_WORKER_BATCH_SIZE: bounded(20, 1, 100),
      COMPANY_WORKER_CONCURRENCY: bounded(1, 1, 4),
    })
    .parse(input);
  return {
    enabled: raw.COMPANY_WORKER_ENABLED,
    fixturesEnabled: raw.COMPANY_FIXTURE_JOBS_ENABLED,
    leaseMs: raw.COMPANY_WORKER_LEASE_MS,
    pollMs: raw.COMPANY_WORKER_POLL_MS,
    batchSize: raw.COMPANY_WORKER_BATCH_SIZE,
    concurrency: raw.COMPANY_WORKER_CONCURRENCY,
  };
}
export async function runCompanyWorkerBatch({
  repository,
  now,
  leaseMs,
  batchSize,
  concurrency,
  shouldStop = () => false,
  processJobs = true,
}: {
  repository: DurableJobsRepository;
  now: () => string;
  leaseMs: number;
  batchSize: number;
  concurrency: number;
  shouldStop?: () => boolean;
  processJobs?: boolean;
}) {
  let claimed = 0,
    completed = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (processJobs && !shouldStop() && claimed < batchSize) {
        claimed++;
        const lease = await repository.claim(now(), leaseMs);
        if (!lease) break;
        try {
          for (let page = lease.job.checkpoint; page < 2; page++) {
            if (!(await repository.commitPage(lease, now(), leaseMs))) break;
            if (page === 1) completed++;
            if (shouldStop()) break;
          }
        } catch {
          await repository.fail(lease, now(), "transient", true);
        }
      }
    }),
  );
  const publications = await repository.consumePublications(now(), batchSize);
  return { completed, publications };
}
