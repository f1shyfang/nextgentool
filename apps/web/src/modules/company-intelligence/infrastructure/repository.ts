import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  researchFirms,
  researchMemberships,
} from "../../research-and-diligence/infrastructure/schema";
import type { DurableJobsRepository, Publication } from "../domain/jobs-types";
import type { MergeRepository, MergeTransaction } from "../domain/merge-types";
import type {
  ReviewRepository,
  ReviewTransaction,
} from "../domain/signal-review-types";
import type {
  SignalDetail,
  SignalRepository,
  SignalTransaction,
} from "../domain/signal-types";
import {
  type Actor,
  CompanyError,
  type CompanyRepository,
  type CompanyTransaction,
} from "../domain/types";
import { createDurableJobsRepository } from "./jobs-repository";
import {
  intelligenceRefreshCapabilities as capabilities,
  intelligenceJobs as jobs,
  intelligenceOutbox as outbox,
  intelligenceIngestionOutcomes as outcomes,
  intelligencePublicationClock as publicationClock,
} from "./jobs-schema";
import {
  intelligenceAssertions as assertions,
  intelligenceAudit as audit,
  intelligenceCompanies as companies,
  intelligenceFinancing as financing,
  intelligenceCompanyMerges as merges,
  intelligenceOverrides as overrides,
  intelligenceCompanyRedirects as redirects,
  intelligenceSignalReports as reports,
  intelligenceRequests as requests,
  intelligenceSignalRevisions as revisions,
  intelligenceSignals as signals,
  intelligenceSignalTransfers as transfers,
} from "./schema";

export function createCompanyRepository(
  databaseUrl: string,
): CompanyRepository & {
  signals: SignalRepository;
  reviews: ReviewRepository;
  merges: MergeRepository;
  jobs: DurableJobsRepository;
  close(): Promise<void>;
} {
  const client = postgres(databaseUrl);
  const db = drizzle(client);
  type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
  const memberScope = (actor: Actor) =>
    and(
      eq(researchMemberships.userId, actor.userId),
      eq(researchMemberships.firmId, actor.firmId),
      eq(researchMemberships.role, actor.role),
    );
  const companyScope = (actor: Actor, id: string) =>
    and(eq(companies.firmId, actor.firmId), eq(companies.id, id));
  const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

  function transactionPort(
    tx: Transaction,
    actor: Actor,
    writable: boolean,
    correlationId: string = randomUUID(),
  ): CompanyTransaction &
    SignalTransaction &
    ReviewTransaction &
    MergeTransaction {
    function requireWrite() {
      if (!writable)
        throw new CompanyError(
          "forbidden",
          "This operation cannot change company records.",
        );
    }
    async function publish(
      event: Omit<
        Publication,
        | "id"
        | "firmId"
        | "sequence"
        | "schemaVersion"
        | "policyVersion"
        | "correlationId"
      >,
    ) {
      requireWrite();
      await canonical(event.companyId);
      const [clock] = await tx
        .insert(publicationClock)
        .values({ firmId: actor.firmId, sequence: "1" })
        .onConflictDoUpdate({
          target: publicationClock.firmId,
          set: { sequence: sql`${publicationClock.sequence} + 1` },
        })
        .returning({ sequence: publicationClock.sequence });
      await tx.insert(outbox).values({
        ...event,
        id: randomUUID(),
        firmId: actor.firmId,
        sequence: clock.sequence,
        schemaVersion: 1,
        policyVersion: "manual-v1",
        correlationId,
      });
    }
    async function canonical(
      id: string,
      enforceWrite = writable,
    ): Promise<string> {
      const seen = new Set<string>();
      let current = id;
      while (!seen.has(current)) {
        seen.add(current);
        const [redirect] = await tx
          .select()
          .from(redirects)
          .where(
            and(
              eq(redirects.firmId, actor.firmId),
              eq(redirects.sourceCompanyId, current),
            ),
          );
        if (!redirect) {
          if (enforceWrite && current !== id)
            throw new CompanyError(
              "conflict",
              `This company was merged. Open /companies/${current}/ before saving.`,
            );
          return current;
        }
        current = redirect.targetCompanyId;
      }
      throw new CompanyError(
        "conflict",
        "Company redirect history contains a cycle.",
      );
    }
    const cohort = (id: string) => sql`(WITH RECURSIVE cohort(id) AS (
      SELECT ${id}::uuid UNION SELECT r.source_company_id FROM intelligence_company_redirects r JOIN cohort c ON r.target_company_id = c.id WHERE r.firm_id = ${actor.firmId}::uuid
    ) SELECT id FROM cohort)`;
    const active = sql`NOT EXISTS (SELECT 1 FROM intelligence_company_redirects r WHERE r.firm_id = ${actor.firmId}::uuid AND r.source_company_id = ${companies.id})`;
    const aliasMatches = (
      match: ReturnType<typeof sql>,
    ) => sql`${companies.id} IN (
      WITH RECURSIVE matching(id) AS (
        SELECT id FROM intelligence_companies WHERE firm_id = ${actor.firmId}::uuid AND (${match})
        UNION SELECT r.target_company_id FROM intelligence_company_redirects r JOIN matching m ON r.source_company_id = m.id WHERE r.firm_id = ${actor.firmId}::uuid
      ) SELECT id FROM matching
    )`;
    return {
      async mergeState(companyId) {
        if ((await canonical(companyId, false)) !== companyId)
          throw new CompanyError(
            "conflict",
            "This company has already been merged. Reload the canonical company.",
          );
        const [company] = await tx
          .select()
          .from(companies)
          .where(companyScope(actor, companyId));
        if (!company) return null;
        const related = cohort(companyId);
        return {
          company,
          durable: {
            jobs: await tx
              .select()
              .from(jobs)
              .where(
                and(
                  eq(jobs.firmId, actor.firmId),
                  sql`${jobs.companyId} IN ${related}`,
                ),
              )
              .orderBy(asc(jobs.id)),
            capabilities: await tx
              .select()
              .from(capabilities)
              .where(
                sql`${capabilities.jobId} IN (SELECT id FROM intelligence_jobs WHERE firm_id = ${actor.firmId}::uuid AND company_id IN ${related})`,
              )
              .orderBy(asc(capabilities.jobId), asc(capabilities.capability)),
            outcomes: await tx
              .select()
              .from(outcomes)
              .where(
                and(
                  eq(outcomes.firmId, actor.firmId),
                  sql`${outcomes.companyId} IN ${related}`,
                ),
              ),
            publications: await tx
              .select()
              .from(outbox)
              .where(
                and(
                  eq(outbox.firmId, actor.firmId),
                  sql`(${outbox.companyId} IN ${related} OR ${outbox.previousCompanyId} IN ${related})`,
                ),
              )
              .orderBy(asc(outbox.sequence)),
          },
          assertions: await tx
            .select()
            .from(assertions)
            .where(
              and(
                eq(assertions.firmId, actor.firmId),
                eq(assertions.companyId, companyId),
              ),
            )
            .orderBy(asc(assertions.id)),
          overrides: await tx
            .select()
            .from(overrides)
            .where(
              and(
                eq(overrides.firmId, actor.firmId),
                eq(overrides.companyId, companyId),
              ),
            )
            .orderBy(asc(overrides.id)),
          reports: await tx
            .select()
            .from(reports)
            .where(
              and(
                eq(reports.firmId, actor.firmId),
                sql`${reports.companyId} IN ${related}`,
              ),
            )
            .orderBy(asc(reports.id)),
          transfers: await tx
            .select()
            .from(transfers)
            .where(
              and(
                eq(transfers.firmId, actor.firmId),
                sql`(${transfers.fromCompanyId} IN ${related} OR ${transfers.toCompanyId} IN ${related})`,
              ),
            )
            .orderBy(asc(transfers.id)),
          audits: await tx
            .select()
            .from(audit)
            .where(
              and(
                eq(audit.firmId, actor.firmId),
                sql`${audit.companyId} IN ${related}`,
              ),
            )
            .orderBy(asc(audit.id)),
          redirects: await tx
            .select()
            .from(redirects)
            .where(
              and(
                eq(redirects.firmId, actor.firmId),
                sql`${redirects.sourceCompanyId} IN ${related}`,
              ),
            )
            .orderBy(asc(redirects.sourceCompanyId)),
        };
      },
      async mergeFacts(sourceId, survivorId, decisions) {
        requireWrite();
        await canonical(sourceId);
        await canonical(survivorId);
        if (sourceId === survivorId)
          throw new CompanyError("invalid", "Choose two different companies.");
        // Release losing pins before cascading source assertions to the survivor.
        for (const decision of decisions) {
          await tx
            .update(overrides)
            .set({ active: false })
            .where(
              and(
                eq(overrides.firmId, actor.firmId),
                inArray(overrides.companyId, [sourceId, survivorId]),
                eq(overrides.field, decision.field),
                decision.overrideId
                  ? ne(overrides.id, decision.overrideId)
                  : undefined,
              ),
            );
        }
        await tx
          .update(assertions)
          .set({ companyId: survivorId })
          .where(
            and(
              eq(assertions.firmId, actor.firmId),
              eq(assertions.companyId, sourceId),
            ),
          );
      },
      async retireCompany(sourceId, survivorId, mergeId, createdAt) {
        requireWrite();
        await canonical(sourceId);
        await canonical(survivorId);
        if (sourceId === survivorId)
          throw new CompanyError("invalid", "Choose two different companies.");
        const cancelled = await tx
          .update(jobs)
          .set({
            state: "cancelled",
            leaseToken: null,
            leaseUntil: null,
            completedAt: createdAt,
            updatedAt: createdAt,
            lastErrorCode: "company_merged",
            version: sql`${jobs.version} + 1`,
          })
          .where(
            and(
              eq(jobs.firmId, actor.firmId),
              sql`${jobs.companyId} IN ${cohort(sourceId)}`,
              inArray(jobs.state, ["queued", "running"]),
            ),
          )
          .returning({ id: jobs.id });
        if (cancelled.length)
          await tx
            .update(capabilities)
            .set({ state: "failed", completedAt: createdAt })
            .where(
              and(
                inArray(
                  capabilities.jobId,
                  cancelled.map((job) => job.id),
                ),
                eq(capabilities.state, "pending"),
              ),
            );
        await tx.insert(redirects).values({
          firmId: actor.firmId,
          sourceCompanyId: sourceId,
          targetCompanyId: survivorId,
          mergeId,
          createdAt,
        });
      },
      async insertMerge(manifest) {
        requireWrite();
        if (
          manifest.firmId !== actor.firmId ||
          manifest.actorId !== actor.userId
        )
          throw new CompanyError("forbidden", "Invalid merge audit context.");
        await tx.insert(merges).values(manifest);
        await publish({
          type: "company.merged",
          companyId: manifest.survivorCompanyId,
          signalId: null,
          revisionId: null,
          previousCompanyId: manifest.sourceCompanyId,
          mergeId: manifest.id,
          material: true,
          createdAt: manifest.createdAt,
        });
      },
      async listCompanies(query) {
        const conditions = [eq(companies.firmId, actor.firmId), active];
        if (query.after) conditions.push(gt(companies.id, query.after));
        if (query.q)
          conditions.push(
            aliasMatches(
              sql`name ILIKE ${`%${escapeLike(query.q)}%`} OR domain ILIKE ${`%${escapeLike(query.q)}%`}`,
            ),
          );
        return tx
          .select()
          .from(companies)
          .where(and(...conditions))
          .orderBy(asc(companies.id))
          .limit(query.limit);
      },
      async candidates(name, domain) {
        const match = aliasMatches(
          domain
            ? sql`lower(name) = ${name.toLowerCase()} OR domain = ${domain}`
            : sql`lower(name) = ${name.toLowerCase()}`,
        );
        return tx
          .select()
          .from(companies)
          .where(and(eq(companies.firmId, actor.firmId), active, match))
          .orderBy(asc(companies.id))
          .limit(100);
      },
      async getCompany(id) {
        id = await canonical(id);
        const [company] = await tx
          .select()
          .from(companies)
          .where(companyScope(actor, id));
        return company ?? null;
      },
      async insertCompany(company) {
        requireWrite();
        if (company.firmId !== actor.firmId)
          throw new CompanyError(
            "forbidden",
            "The company belongs to another firm.",
          );
        await tx.insert(companies).values(company);
      },
      async bumpVersion(id, expectedVersion, updatedAt) {
        requireWrite();
        await canonical(id);
        const changed = await tx
          .update(companies)
          .set({ version: expectedVersion + 1, updatedAt })
          .where(
            and(
              companyScope(actor, id),
              eq(companies.version, expectedVersion),
            ),
          )
          .returning({ id: companies.id });
        if (!changed.length)
          throw new CompanyError(
            "conflict",
            "The company has changed. Reload before saving.",
          );
      },
      async assertions(companyId) {
        companyId = await canonical(companyId, false);
        return tx
          .select()
          .from(assertions)
          .where(
            and(
              eq(assertions.firmId, actor.firmId),
              eq(assertions.companyId, companyId),
            ),
          )
          .orderBy(asc(assertions.createdAt), asc(assertions.id));
      },
      async insertAssertion(assertion) {
        requireWrite();
        await canonical(assertion.companyId);
        if (assertion.firmId !== actor.firmId)
          throw new CompanyError(
            "forbidden",
            "The assertion belongs to another firm.",
          );
        await tx.insert(assertions).values(assertion);
      },
      async reviewAssertion(id, companyId, status) {
        requireWrite();
        await canonical(companyId);
        const changed = await tx
          .update(assertions)
          .set({ reviewStatus: status })
          .where(
            and(
              eq(assertions.firmId, actor.firmId),
              eq(assertions.companyId, companyId),
              eq(assertions.id, id),
            ),
          )
          .returning({ id: assertions.id });
        if (!changed.length)
          throw new CompanyError("not_found", "The assertion was not found.");
      },
      async overrides(companyId) {
        companyId = await canonical(companyId, false);
        return tx
          .select()
          .from(overrides)
          .where(
            and(
              eq(overrides.firmId, actor.firmId),
              eq(overrides.companyId, companyId),
            ),
          )
          .orderBy(asc(overrides.createdAt), asc(overrides.id));
      },
      async releaseOverrides(companyId, field) {
        requireWrite();
        await canonical(companyId);
        await tx
          .update(overrides)
          .set({ active: false })
          .where(
            and(
              eq(overrides.firmId, actor.firmId),
              eq(overrides.companyId, companyId),
              eq(overrides.field, field),
              eq(overrides.active, true),
            ),
          );
      },
      async insertOverride(override) {
        requireWrite();
        await canonical(override.companyId);
        if (override.firmId !== actor.firmId)
          throw new CompanyError(
            "forbidden",
            "The override belongs to another firm.",
          );
        await tx.insert(overrides).values(override);
      },
      async appendAudit(event) {
        requireWrite();
        if (event.firmId !== actor.firmId || event.actorId !== actor.userId)
          throw new CompanyError("forbidden", "Invalid company audit context.");
        await tx.insert(audit).values(event);
      },
      async listSignals(companyId) {
        companyId = await canonical(companyId, false);
        const records = await tx
          .select()
          .from(signals)
          .where(
            and(
              eq(signals.firmId, actor.firmId),
              eq(signals.companyId, companyId),
            ),
          )
          .orderBy(desc(signals.createdAt), desc(signals.id));
        if (!records.length) return [];
        const history = await tx
          .select()
          .from(revisions)
          .where(
            and(
              eq(revisions.firmId, actor.firmId),
              inArray(
                revisions.signalId,
                records.map((signal) => signal.id),
              ),
            ),
          )
          .orderBy(asc(revisions.revision));
        return records.map((signal) => ({
          signal,
          revisions: history.filter(
            (revision) => revision.signalId === signal.id,
          ),
        }));
      },
      async getSignal(companyId, signalId) {
        companyId = await canonical(companyId, false);
        const [signal] = await tx
          .select()
          .from(signals)
          .where(
            and(
              eq(signals.firmId, actor.firmId),
              eq(signals.companyId, companyId),
              eq(signals.id, signalId),
            ),
          );
        if (!signal) return null;
        const history = await tx
          .select()
          .from(revisions)
          .where(
            and(
              eq(revisions.firmId, actor.firmId),
              eq(revisions.signalId, signalId),
            ),
          )
          .orderBy(asc(revisions.revision));
        return { signal, revisions: history } satisfies SignalDetail;
      },
      async findDuplicate(companyId, key, excludeId) {
        const conditions = [
          eq(signals.firmId, actor.firmId),
          eq(signals.companyId, companyId),
          eq(signals.duplicateKey, key),
        ];
        if (excludeId) conditions.push(ne(signals.id, excludeId));
        const [match] = await tx
          .select()
          .from(signals)
          .where(and(...conditions))
          .orderBy(asc(signals.id))
          .limit(1);
        return match ?? null;
      },
      async insertSignal(signal) {
        requireWrite();
        await canonical(signal.companyId);
        if (signal.firmId !== actor.firmId)
          throw new CompanyError(
            "forbidden",
            "The signal belongs to another firm.",
          );
        await tx.insert(signals).values(signal);
      },
      async saveSignal(signal, expectedVersion) {
        requireWrite();
        await canonical(signal.companyId);
        if (signal.firmId !== actor.firmId)
          throw new CompanyError(
            "forbidden",
            "The signal belongs to another firm.",
          );
        const changed = await tx
          .update(signals)
          .set({
            version: signal.version,
            duplicateKey: signal.duplicateKey,
            updatedAt: signal.updatedAt,
          })
          .where(
            and(
              eq(signals.firmId, actor.firmId),
              eq(signals.companyId, signal.companyId),
              eq(signals.id, signal.id),
              eq(signals.version, expectedVersion),
            ),
          )
          .returning({ id: signals.id });
        if (!changed.length)
          throw new CompanyError(
            "conflict",
            "The signal has changed. Load its latest revision.",
          );
      },
      async appendRevision(revision) {
        requireWrite();
        await canonical(revision.companyId);
        if (
          revision.firmId !== actor.firmId ||
          revision.createdBy !== actor.userId
        )
          throw new CompanyError(
            "forbidden",
            "Invalid signal revision context.",
          );
        const [head] = await tx
          .select({ id: signals.id })
          .from(signals)
          .where(
            and(
              eq(signals.firmId, actor.firmId),
              eq(signals.companyId, revision.companyId),
              eq(signals.id, revision.signalId),
            ),
          );
        if (!head)
          throw new CompanyError(
            "forbidden",
            "The revision must match the current signal company.",
          );
        const [previous] = await tx
          .select({ companyId: revisions.companyId })
          .from(revisions)
          .where(
            and(
              eq(revisions.firmId, actor.firmId),
              eq(revisions.signalId, revision.signalId),
            ),
          )
          .orderBy(desc(revisions.revision))
          .limit(1);
        await tx.insert(revisions).values(revision);
        await publish({
          type: !previous
            ? "signal.created"
            : previous.companyId !== revision.companyId
              ? "signal.reassociated"
              : "signal.corrected",
          companyId: revision.companyId,
          signalId: revision.signalId,
          revisionId: revision.id,
          previousCompanyId:
            previous && previous.companyId !== revision.companyId
              ? previous.companyId
              : null,
          mergeId: null,
          material: revision.material,
          createdAt: revision.createdAt,
        });
      },
      async replaceFinancing(companyId, signalId, row) {
        requireWrite();
        await tx
          .delete(financing)
          .where(
            and(
              eq(financing.firmId, actor.firmId),
              eq(financing.companyId, companyId),
              eq(financing.signalId, signalId),
            ),
          );
        if (row) {
          if (
            row.firmId !== actor.firmId ||
            row.companyId !== companyId ||
            row.signalId !== signalId
          )
            throw new CompanyError(
              "forbidden",
              "Invalid financing projection context.",
            );
          await tx.insert(financing).values(row);
        }
      },
      async listReports(companyId) {
        companyId = await canonical(companyId, false);
        return tx
          .select()
          .from(reports)
          .where(
            and(
              eq(reports.firmId, actor.firmId),
              sql`${reports.companyId} IN ${cohort(companyId)}`,
            ),
          )
          .orderBy(desc(reports.createdAt), desc(reports.id));
      },
      async getReport(companyId, id) {
        companyId = await canonical(companyId, false);
        const [report] = await tx
          .select()
          .from(reports)
          .where(
            and(
              eq(reports.firmId, actor.firmId),
              sql`${reports.companyId} IN ${cohort(companyId)}`,
              eq(reports.id, id),
            ),
          );
        return report ?? null;
      },
      async insertReport(report) {
        requireWrite();
        await canonical(report.companyId);
        if (report.firmId !== actor.firmId || report.createdBy !== actor.userId)
          throw new CompanyError("forbidden", "Invalid report context.");
        await tx.insert(reports).values(report);
      },
      async saveReport(report, expectedVersion) {
        requireWrite();
        if (
          report.firmId !== actor.firmId ||
          report.resolvedBy !== actor.userId
        )
          throw new CompanyError(
            "forbidden",
            "Invalid report resolution context.",
          );
        const changed = await tx
          .update(reports)
          .set({
            status: report.status,
            version: report.version,
            resolutionReason: report.resolutionReason,
            resolvedBy: report.resolvedBy,
            resolvedAt: report.resolvedAt,
          })
          .where(
            and(
              eq(reports.firmId, actor.firmId),
              eq(reports.companyId, report.companyId),
              eq(reports.id, report.id),
              eq(reports.version, expectedVersion),
            ),
          )
          .returning({ id: reports.id });
        if (!changed.length)
          throw new CompanyError(
            "conflict",
            "The report has changed. Load the latest report.",
          );
      },
      async moveSignal(sourceCompanyId, signal, newCompanyId, expectedVersion) {
        requireWrite();
        await canonical(sourceCompanyId);
        await canonical(newCompanyId);
        if (signal.firmId !== actor.firmId || signal.companyId !== newCompanyId)
          throw new CompanyError(
            "forbidden",
            "Invalid signal reassociation context.",
          );
        const changed = await tx
          .update(signals)
          .set({
            companyId: newCompanyId,
            version: signal.version,
            duplicateKey: signal.duplicateKey,
            updatedAt: signal.updatedAt,
          })
          .where(
            and(
              eq(signals.firmId, actor.firmId),
              eq(signals.companyId, sourceCompanyId),
              eq(signals.id, signal.id),
              eq(signals.version, expectedVersion),
            ),
          )
          .returning({ id: signals.id });
        if (!changed.length)
          throw new CompanyError(
            "conflict",
            "The signal has changed. Preview its latest association.",
          );
      },
      async listTransfers(companyId) {
        companyId = await canonical(companyId, false);
        return tx
          .select()
          .from(transfers)
          .where(
            and(
              eq(transfers.firmId, actor.firmId),
              or(
                sql`${transfers.fromCompanyId} IN ${cohort(companyId)}`,
                sql`${transfers.toCompanyId} IN ${cohort(companyId)}`,
              ),
            ),
          )
          .orderBy(desc(transfers.createdAt), desc(transfers.id));
      },
      async insertTransfer(transfer) {
        requireWrite();
        if (
          transfer.firmId !== actor.firmId ||
          transfer.createdBy !== actor.userId
        )
          throw new CompanyError(
            "forbidden",
            "Invalid signal transfer context.",
          );
        await tx.insert(transfers).values(transfer);
      },
      async financingHistory(companyId, filters) {
        companyId = await canonical(companyId, false);
        const conditions = [
          eq(financing.firmId, actor.firmId),
          eq(financing.companyId, companyId),
        ];
        if (filters.currency)
          conditions.push(eq(financing.currency, filters.currency));
        if (filters.roundType)
          conditions.push(eq(financing.roundType, filters.roundType));
        if (filters.minAmount !== undefined)
          conditions.push(gte(financing.amount, filters.minAmount));
        if (filters.maxAmount !== undefined)
          conditions.push(lte(financing.amount, filters.maxAmount));
        if (filters.from) conditions.push(gte(financing.dateEnd, filters.from));
        if (filters.to) conditions.push(lte(financing.dateStart, filters.to));
        return tx
          .select()
          .from(financing)
          .where(and(...conditions))
          .orderBy(
            sql`${financing.dateStart} DESC NULLS LAST`,
            desc(financing.createdAt),
            desc(financing.signalId),
          );
      },
    };
  }

  const scoped = {
    async read<T>(
      actor: Actor,
      operation: (
        tx: Transaction,
        port: ReturnType<typeof transactionPort>,
      ) => Promise<T>,
    ): Promise<T> {
      return db.transaction(
        async (tx) => {
          const [membership] = await tx
            .select()
            .from(researchMemberships)
            .where(memberScope(actor));
          if (!membership)
            throw new CompanyError(
              "forbidden",
              "Your firm membership has changed. Sign in again.",
            );
          return operation(tx, transactionPort(tx, actor, false));
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },
    async write<T>(
      actor: Actor,
      requestId: string,
      fingerprint: string,
      operation: (
        tx: Transaction,
        port: ReturnType<typeof transactionPort>,
      ) => Promise<T>,
    ): Promise<T> {
      return db.transaction(async (tx) => {
        // Match Research administration's lock order so revocation cannot race an authorized write.
        const [firm] = await tx
          .select({ id: researchFirms.id })
          .from(researchFirms)
          .where(eq(researchFirms.id, actor.firmId))
          .for("update");
        const [membership] = await tx
          .select()
          .from(researchMemberships)
          .where(memberScope(actor))
          .for("share");
        if (!firm || !membership || actor.role === "viewer")
          throw new CompanyError(
            "forbidden",
            "You cannot change company records in this firm.",
          );
        const scope = and(
          eq(requests.firmId, actor.firmId),
          eq(requests.actorId, actor.userId),
          eq(requests.requestId, requestId),
        );
        const [previous] = await tx.select().from(requests).where(scope);
        if (previous) {
          if (previous.fingerprint !== fingerprint)
            throw new CompanyError(
              "conflict",
              "The request ID was already used for different changes.",
            );
          return previous.result as T;
        }
        const result = await operation(
          tx,
          transactionPort(tx, actor, true, requestId),
        );
        await tx.insert(requests).values({
          firmId: actor.firmId,
          actorId: actor.userId,
          requestId,
          fingerprint,
          result,
        });
        return result;
      });
    },
  };
  const access = {
    read<T>(
      actor: Actor,
      operation: (port: ReturnType<typeof transactionPort>) => Promise<T>,
    ) {
      return scoped.read(actor, (_tx, port) => operation(port));
    },
    write<T>(
      actor: Actor,
      requestId: string,
      fingerprint: string,
      operation: (port: ReturnType<typeof transactionPort>) => Promise<T>,
    ) {
      return scoped.write(actor, requestId, fingerprint, (_tx, port) =>
        operation(port),
      );
    },
  };
  const durableJobs = createDurableJobsRepository({
    db,
    read: scoped.read,
    write: scoped.write,
    port: transactionPort,
  });
  return {
    ...access,
    signals: access,
    reviews: access,
    merges: access,
    jobs: durableJobs,
    async actorFor(userId) {
      const [actor] = await db
        .select()
        .from(researchMemberships)
        .where(eq(researchMemberships.userId, userId));
      return actor ?? null;
    },
    async close() {
      await client.end();
    },
  };
}
