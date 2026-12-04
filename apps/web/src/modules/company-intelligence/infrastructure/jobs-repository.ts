import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  researchFirms,
  researchMemberships,
} from "../../research-and-diligence/infrastructure/schema";
import type {
  DurableJob,
  DurableJobsRepository,
  JobCoreTransaction,
  JobLease,
} from "../domain/jobs-types";
import { duplicateKey, signalPayloadSchema } from "../domain/signal-policy";
import { type Actor, CompanyError } from "../domain/types";
import {
  intelligenceRefreshCapabilities as capabilities,
  intelligencePublicationCheckpoints as checkpoints,
  intelligenceJobs as jobs,
  intelligenceOutbox as outbox,
  intelligenceIngestionOutcomes as outcomes,
  intelligencePublicationReceipts as receipts,
} from "./jobs-schema";

type DB = PostgresJsDatabase;
type TX = Parameters<Parameters<DB["transaction"]>[0]>[0];
type Dependencies = {
  db: DB;
  read<T>(
    actor: Actor,
    operation: (tx: TX, core: JobCoreTransaction) => Promise<T>,
  ): Promise<T>;
  write<T>(
    actor: Actor,
    requestId: string,
    fingerprint: string,
    operation: (tx: TX, core: JobCoreTransaction) => Promise<T>,
  ): Promise<T>;
  port(
    tx: TX,
    actor: Actor,
    writable: boolean,
    correlationId: string,
  ): JobCoreTransaction;
};
const publicJob = ({
  leaseToken: _token,
  ...job
}: typeof jobs.$inferSelect): DurableJob => job;
const cohort = (firm: string, id: string) =>
  sql`(WITH RECURSIVE cohort(id) AS (SELECT ${id}::uuid UNION SELECT r.source_company_id FROM intelligence_company_redirects r JOIN cohort c ON r.target_company_id=c.id WHERE r.firm_id=${firm}::uuid) SELECT id FROM cohort)`;
const admin = (actor: Actor) => {
  if (actor.role !== "admin")
    throw new CompanyError("forbidden", "Administrator membership is required");
};
const at = (now: string, ms: number) =>
  new Date(Date.parse(now) + ms).toISOString();
const MAX_ATTEMPTS = 6;
const WINDOW = 24 * 60 * 60 * 1000;
export function createDurableJobsRepository({
  db,
  read,
  write,
  port,
}: Dependencies): DurableJobsRepository {
  async function canonical(tx: TX, firmId: string, id: string) {
    const seen = new Set<string>();
    while (!seen.has(id)) {
      seen.add(id);
      const rows = await tx.execute(
        sql`SELECT target_company_id FROM intelligence_company_redirects WHERE firm_id=${firmId}::uuid AND source_company_id=${id}::uuid`,
      );
      if (!rows[0]) return id;
      id = String(rows[0].target_company_id);
    }
    throw new CompanyError(
      "conflict",
      "Company redirect history contains a cycle",
    );
  }
  async function audit(
    core: JobCoreTransaction,
    actor: Actor,
    companyId: string,
    action: string,
    detail: Record<string, unknown>,
    now: string,
  ) {
    await core.appendAudit({
      id: randomUUID(),
      firmId: actor.firmId,
      companyId,
      actorId: actor.userId,
      action,
      detail,
      createdAt: now,
    });
  }
  async function locked(
    lease: JobLease,
    now: string,
    operation: (tx: TX, job: typeof jobs.$inferSelect) => Promise<boolean>,
  ) {
    return db.transaction(async (tx) => {
      await tx
        .select({ id: researchFirms.id })
        .from(researchFirms)
        .where(eq(researchFirms.id, lease.job.firmId))
        .for("update");
      const [job] = await tx
        .select()
        .from(jobs)
        .where(
          and(eq(jobs.id, lease.job.id), eq(jobs.firmId, lease.job.firmId)),
        )
        .for("update");
      if (
        job?.state !== "running" ||
        job.leaseToken !== lease.token ||
        !job.leaseUntil ||
        Date.parse(job.leaseUntil) <= Date.parse(now)
      )
        return false;
      return operation(tx, job);
    });
  }
  return {
    async workspace(actor, companyId) {
      admin(actor);
      return read(actor, async (tx, core) => {
        const company = await core.getCompany(companyId);
        if (!company) throw new CompanyError("not_found", "Company not found");
        const list = await tx
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.firmId, actor.firmId),
              inArray(jobs.companyId, cohort(actor.firmId, company.id)),
            ),
          )
          .orderBy(desc(jobs.createdAt), desc(jobs.id))
          .limit(50);
        const caps = list.length
          ? await tx
              .select({
                jobId: capabilities.jobId,
                capability: capabilities.capability,
                state: capabilities.state,
                completedAt: capabilities.completedAt,
              })
              .from(capabilities)
              .where(
                and(
                  eq(capabilities.firmId, actor.firmId),
                  inArray(
                    capabilities.jobId,
                    list.map((j) => j.id),
                  ),
                ),
              )
          : [];
        const publications = await tx
          .select()
          .from(outbox)
          .where(
            and(
              eq(outbox.firmId, actor.firmId),
              inArray(outbox.companyId, cohort(actor.firmId, company.id)),
            ),
          )
          .orderBy(desc(outbox.sequence))
          .limit(50);
        return { jobs: list.map(publicJob), capabilities: caps, publications };
      });
    },
    async enqueue(actor, companyId, requestId, fingerprint, now) {
      admin(actor);
      return write(actor, requestId, fingerprint, async (tx, core) => {
        const company = await core.getCompany(companyId);
        if (!company) throw new CompanyError("not_found", "Company not found");
        const [live] = await tx
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.firmId, actor.firmId),
              inArray(jobs.companyId, cohort(actor.firmId, company.id)),
              inArray(jobs.state, ["queued", "running"]),
            ),
          )
          .limit(1);
        if (live) return publicJob(live);
        const job = {
          id: randomUUID(),
          firmId: actor.firmId,
          companyId: company.id,
          requestedBy: actor.userId,
          fixture: "starter_v1" as const,
          state: "queued" as const,
          checkpoint: 0,
          attempts: 0,
          version: 1,
          availableAt: now,
          leaseUntil: null,
          leaseToken: null,
          runStartedAt: null,
          completedAt: null,
          lastErrorCode: null,
          createdAt: now,
          updatedAt: now,
        };
        await tx.insert(jobs).values(job);
        await tx.insert(capabilities).values(
          ["profile", "signals"].map((capability) => ({
            firmId: actor.firmId,
            jobId: job.id,
            capability: capability as "profile" | "signals",
            state: "pending" as const,
            completedAt: null,
          })),
        );
        await audit(
          core,
          actor,
          company.id,
          "refresh.enqueued",
          { jobId: job.id, fixture: job.fixture },
          now,
        );
        return publicJob(job);
      });
    },
    async replay(
      actor,
      companyId,
      jobId,
      expectedVersion,
      reason,
      requestId,
      fingerprint,
      now,
    ) {
      admin(actor);
      return write(actor, requestId, fingerprint, async (tx, core) => {
        const company = await core.getCompany(companyId);
        if (!company) throw new CompanyError("not_found", "Company not found");
        const [job] = await tx
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.id, jobId),
              eq(jobs.firmId, actor.firmId),
              inArray(jobs.companyId, cohort(actor.firmId, company.id)),
            ),
          );
        if (!job) throw new CompanyError("not_found", "Refresh job not found");
        if (
          job.version !== expectedVersion ||
          !["failed", "cancelled"].includes(job.state)
        )
          throw new CompanyError(
            "conflict",
            "Job changed or is not replayable",
          );
        const [live] = await tx
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.firmId, actor.firmId),
              inArray(jobs.companyId, cohort(actor.firmId, company.id)),
              inArray(jobs.state, ["queued", "running"]),
            ),
          );
        if (live)
          throw new CompanyError("conflict", "A refresh is already active");
        const [saved] = await tx
          .update(jobs)
          .set({
            companyId: company.id,
            requestedBy: actor.userId,
            state: "queued",
            attempts: 0,
            version: job.version + 1,
            availableAt: now,
            leaseUntil: null,
            leaseToken: null,
            runStartedAt: null,
            completedAt: null,
            lastErrorCode: null,
            updatedAt: now,
          })
          .where(eq(jobs.id, job.id))
          .returning();
        await tx
          .update(capabilities)
          .set({ state: "pending", completedAt: null })
          .where(
            and(
              eq(capabilities.jobId, job.id),
              eq(capabilities.state, "failed"),
            ),
          );
        await audit(
          core,
          actor,
          company.id,
          "refresh.replayed",
          { jobId, reason },
          now,
        );
        return publicJob(saved);
      });
    },
    async claim(now, leaseMs) {
      return db.transaction(async (tx) => {
        const rows = await tx.execute(
          sql`SELECT f.id FROM research_firms f WHERE EXISTS (SELECT 1 FROM intelligence_jobs j WHERE j.firm_id=f.id AND ((j.state='queued' AND j.available_at<=${now}::timestamptz) OR (j.state='running' AND j.lease_until<=${now}::timestamptz))) ORDER BY f.id FOR UPDATE SKIP LOCKED LIMIT 1`,
        );
        if (!rows[0]) return null;
        const firm = String(rows[0].id);
        const candidates = await tx
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.firmId, firm),
              sql`((${jobs.state}='queued' AND ${jobs.availableAt}<=${now}::timestamptz) OR (${jobs.state}='running' AND ${jobs.leaseUntil}<=${now}::timestamptz))`,
            ),
          )
          .orderBy(asc(jobs.availableAt), asc(jobs.id))
          .limit(1)
          .for("update");
        const job = candidates[0];
        if (!job) return null;
        if (
          job.attempts >= MAX_ATTEMPTS ||
          (job.runStartedAt &&
            Date.parse(now) - Date.parse(job.runStartedAt) >= WINDOW)
        ) {
          await tx
            .update(jobs)
            .set({
              state: "failed",
              leaseToken: null,
              leaseUntil: null,
              lastErrorCode: "retry_exhausted",
              completedAt: now,
              updatedAt: now,
              version: job.version + 1,
            })
            .where(eq(jobs.id, job.id));
          await tx
            .update(capabilities)
            .set({ state: "failed", completedAt: now })
            .where(
              and(
                eq(capabilities.jobId, job.id),
                eq(capabilities.state, "pending"),
              ),
            );
          return null;
        }
        const token = randomUUID();
        const [saved] = await tx
          .update(jobs)
          .set({
            state: "running",
            attempts: job.attempts + 1,
            version: job.version + 1,
            runStartedAt: job.runStartedAt ?? now,
            leaseUntil: at(now, leaseMs),
            leaseToken: token,
            updatedAt: now,
          })
          .where(eq(jobs.id, job.id))
          .returning();
        return { job: publicJob(saved), token };
      });
    },
    async renew(lease, now, leaseMs) {
      return locked(lease, now, async (tx, job) => {
        await tx
          .update(jobs)
          .set({ leaseUntil: at(now, leaseMs), updatedAt: now })
          .where(eq(jobs.id, job.id));
        return true;
      });
    },
    async commitPage(lease, now, leaseMs) {
      return locked(lease, now, async (tx, job) => {
        const [member] = await tx
          .select()
          .from(researchMemberships)
          .where(
            and(
              eq(researchMemberships.userId, job.requestedBy),
              eq(researchMemberships.firmId, job.firmId),
            ),
          )
          .for("share");
        if (!member || !["admin", "contributor"].includes(member.role)) {
          await tx
            .update(jobs)
            .set({
              state: "cancelled",
              leaseToken: null,
              leaseUntil: null,
              completedAt: now,
              lastErrorCode: "membership_changed",
              updatedAt: now,
              version: job.version + 1,
            })
            .where(eq(jobs.id, job.id));
          await tx
            .update(capabilities)
            .set({ state: "failed", completedAt: now })
            .where(
              and(
                eq(capabilities.jobId, job.id),
                eq(capabilities.state, "pending"),
              ),
            );
          return false;
        }
        const actor: Actor = {
          userId: member.userId,
          firmId: member.firmId,
          role: member.role,
        };
        const companyId = await canonical(tx, job.firmId, job.companyId);
        const core = port(tx, actor, true, job.id);
        const company = await core.getCompany(companyId);
        if (!company) throw new CompanyError("not_found", "Company not found");
        const page = job.checkpoint;
        if (page >= 2) return false;
        const [seen] = await tx
          .select()
          .from(outcomes)
          .where(
            and(
              eq(outcomes.firmId, job.firmId),
              inArray(outcomes.companyId, cohort(job.firmId, company.id)),
              eq(outcomes.fixture, job.fixture),
              eq(outcomes.page, page),
            ),
          )
          .limit(1);
        if (!seen) {
          const id = randomUUID();
          if (page === 0) {
            await core.insertAssertion({
              id,
              firmId: job.firmId,
              companyId: company.id,
              field: "description",
              value:
                "[Fixture] profile for worker verification. This is sample data.",
              sourceUrl: "https://example.com/company-intelligence-fixture",
              sourceTitle: "[Fixture] profile",
              observedAt: now,
              claimKind: "manual",
              reviewStatus: "unreviewed",
              superseded: false,
              createdBy: member.userId,
              createdAt: now,
            });
          } else {
            const payload = signalPayloadSchema.parse({
              category: "product",
              title: "[Fixture] product launch",
              summary: "Sample fixture signal for durable worker verification.",
              eventDate: { precision: "unknown", value: null },
              sources: [
                {
                  url: "https://example.com/company-intelligence-fixture",
                  title: "[Fixture] product launch",
                  publishedOn: null,
                  observedAt: now,
                },
              ],
              financing: null,
              status: "unreviewed",
            });
            await core.insertSignal({
              id,
              firmId: job.firmId,
              companyId: company.id,
              version: 1,
              duplicateKey: duplicateKey(payload),
              createdBy: member.userId,
              createdAt: now,
              updatedAt: now,
            });
            await core.appendRevision({
              id: randomUUID(),
              firmId: job.firmId,
              companyId: company.id,
              signalId: id,
              revision: 1,
              payload,
              material: true,
              reason: "Fixture refresh ingestion",
              createdBy: member.userId,
              createdAt: now,
            });
          }
          await tx.insert(outcomes).values({
            firmId: job.firmId,
            companyId: company.id,
            fixture: job.fixture,
            page,
            entityId: id,
            jobId: job.id,
            createdAt: now,
          });
          await core.bumpVersion(company.id, company.version, now);
          await audit(
            core,
            actor,
            company.id,
            "refresh.page_committed",
            { jobId: job.id, page, entityId: id },
            now,
          );
        }
        await tx
          .update(capabilities)
          .set({ state: "succeeded", completedAt: now })
          .where(
            and(
              eq(capabilities.jobId, job.id),
              eq(capabilities.capability, page === 0 ? "profile" : "signals"),
            ),
          );
        await tx
          .update(jobs)
          .set({
            checkpoint: page + 1,
            state: page === 1 ? "succeeded" : "running",
            leaseToken: page === 1 ? null : job.leaseToken,
            leaseUntil: page === 1 ? null : at(now, leaseMs),
            completedAt: page === 1 ? now : null,
            lastErrorCode: null,
            updatedAt: now,
            version: job.version + 1,
          })
          .where(eq(jobs.id, job.id));
        return true;
      });
    },
    async fail(lease, now, errorCode, retryable) {
      return locked(lease, now, async (tx, job) => {
        const retry =
          retryable &&
          job.attempts < MAX_ATTEMPTS &&
          !!job.runStartedAt &&
          Date.parse(now) - Date.parse(job.runStartedAt) < WINDOW;
        const jitter = Math.floor(Math.random() * 1000);
        await tx
          .update(jobs)
          .set({
            state: retry ? "queued" : "failed",
            availableAt: retry
              ? at(now, Math.min(60_000, 1000 * 2 ** job.attempts) + jitter)
              : now,
            leaseToken: null,
            leaseUntil: null,
            lastErrorCode: errorCode,
            completedAt: retry ? null : now,
            updatedAt: now,
            version: job.version + 1,
          })
          .where(eq(jobs.id, job.id));
        if (!retry)
          await tx
            .update(capabilities)
            .set({ state: "failed", completedAt: now })
            .where(
              and(
                eq(capabilities.jobId, job.id),
                eq(capabilities.state, "pending"),
              ),
            );
        return true;
      });
    },
    async consumePublications(now, limit) {
      const bounded = Math.max(1, Math.min(100, limit));
      return db.transaction(async (tx) => {
        const firms = await tx.execute(
          sql`SELECT f.id FROM research_firms f WHERE EXISTS (SELECT 1 FROM intelligence_outbox o WHERE o.firm_id=f.id AND o.sequence>COALESCE((SELECT p.sequence FROM intelligence_publication_checkpoints p WHERE p.firm_id=f.id AND p.consumer='intelligence-internal-v1'),0)) ORDER BY f.id FOR UPDATE SKIP LOCKED LIMIT 1`,
        );
        if (!firms[0]) return 0;
        const firmId = String(firms[0].id),
          consumer = "intelligence-internal-v1";
        const [checkpoint] = await tx
          .select()
          .from(checkpoints)
          .where(
            and(
              eq(checkpoints.firmId, firmId),
              eq(checkpoints.consumer, consumer),
            ),
          );
        const events = await tx
          .select()
          .from(outbox)
          .where(
            and(
              eq(outbox.firmId, firmId),
              gt(outbox.sequence, checkpoint?.sequence ?? "0"),
            ),
          )
          .orderBy(asc(outbox.sequence))
          .limit(bounded);
        for (const event of events)
          await tx
            .insert(receipts)
            .values({
              firmId,
              consumer,
              publicationId: event.id,
              sequence: event.sequence,
              receivedAt: now,
            })
            .onConflictDoNothing();
        if (events.length)
          await tx
            .insert(checkpoints)
            .values({
              firmId,
              consumer,
              sequence: events[events.length - 1].sequence,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [checkpoints.firmId, checkpoints.consumer],
              set: {
                sequence: events[events.length - 1].sequence,
                updatedAt: now,
              },
            });
        return events.length;
      });
    },
  };
}
