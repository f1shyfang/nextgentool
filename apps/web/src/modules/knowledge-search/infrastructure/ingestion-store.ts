import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { database } from "../../users/infrastructure/database";
import {
  type ClaimedJob,
  type IngestionStore,
  type KnowledgeIndex,
  type PassageInput,
  PIPELINE_VERSION,
  type ProcessingInfo,
  processingErrorMessage,
  type SearchHit,
} from "../domain/processing";
import {
  type Actor,
  KnowledgeError,
  type Source,
  type SourceKind,
} from "../domain/source";
import {
  knowledgeIngestionJobs as jobs,
  knowledgePassages as passages,
  knowledgeSourceVersions as revisions,
  knowledgeSources as sources,
} from "./schema";

type Transaction = Parameters<Parameters<typeof database.transaction>[0]>[0];
type Db = Transaction | typeof database;
const readable = (actor: Actor) =>
  and(
    eq(sources.firmId, actor.firmId),
    isNull(sources.deletedAt),
    or(eq(sources.visibility, "firm"), eq(sources.createdBy, actor.userId)),
  );

export async function enqueueSource(
  tx: Transaction,
  sourceId: string,
  version: number,
  kind: SourceKind,
) {
  await tx
    .update(jobs)
    .set({
      state: "superseded",
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(jobs.sourceId, sourceId),
        inArray(jobs.state, ["queued", "processing"]),
        or(
          sql`${jobs.sourceVersion} <> ${version}`,
          sql`${jobs.pipelineVersion} <> ${PIPELINE_VERSION}`,
        ),
      ),
    );
  await tx
    .insert(jobs)
    .values({
      sourceId,
      sourceVersion: version,
      pipelineVersion: PIPELINE_VERSION,
      scanState: kind === "note" ? "not_required" : "pending",
    })
    .onConflictDoNothing();
}

export async function enrichSources<T extends Source>(
  tx: Db,
  items: T[],
): Promise<(T & { processing: ProcessingInfo })[]> {
  if (!items.length) return [];
  const allJobs = await tx
    .select()
    .from(jobs)
    .where(
      inArray(
        jobs.sourceId,
        items.map((source) => source.id),
      ),
    );
  return items.map((source) => {
    const current = allJobs.find(
      (job) =>
        job.sourceId === source.id &&
        job.sourceVersion === source.version &&
        job.pipelineVersion === PIPELINE_VERSION,
    );
    const activeId = (source as T & { activeIndexJobId?: string | null })
      .activeIndexJobId;
    const active = allJobs.find(
      (job) => job.id === activeId && job.state === "ready",
    );
    return {
      ...source,
      processing: {
        state: current?.state ?? "queued",
        error: processingErrorMessage(current?.errorCode ?? null),
        attempts: current?.attempts ?? 0,
        indexedVersion: active?.sourceVersion ?? null,
        scanState:
          current?.scanState ??
          (source.kind === "note" ? "not_required" : "pending"),
      },
    };
  });
}

const lease = (job: ClaimedJob) =>
  and(
    eq(jobs.id, job.id),
    eq(jobs.sourceId, job.sourceId),
    eq(jobs.sourceVersion, job.sourceVersion),
    eq(jobs.pipelineVersion, PIPELINE_VERSION),
    eq(jobs.state, "processing"),
    eq(jobs.leaseToken, job.leaseToken),
    sql`${jobs.leaseExpiresAt} > now()`,
    sql`exists (select 1 from ${sources} where ${sources.id} = ${jobs.sourceId} and ${sources.version} = ${jobs.sourceVersion} and ${sources.deletedAt} is null)`,
  );
// A later scanner verdict cannot silently override a known infected original.
const noInfectedContent = sql`not exists (select 1 from knowledge_ingestion_jobs infected join knowledge_source_versions bad on bad.source_id=infected.source_id and bad.version=infected.source_version join knowledge_source_versions cited on cited.source_id=${jobs.sourceId} and cited.version=${jobs.sourceVersion} where infected.source_id=${sources.id} and infected.scan_state='infected' and bad.content_hash=cited.content_hash)`;
const hitColumns = {
  sourceId: sources.id,
  title: sources.title,
  kind: sources.kind,
  sourceVersion: jobs.sourceVersion,
  currentVersion: sources.version,
  passageId: passages.id,
  locator: passages.locator,
  excerpt: sql<string>`left(${passages.text}, 500)`,
};

export class DrizzleIngestionStore implements IngestionStore, KnowledgeIndex {
  async claim(): Promise<ClaimedJob | null> {
    // Lock job rows only: source writers take source then job locks.
    await database.execute(sql`with expired as (
      select id from knowledge_ingestion_jobs where state='processing' and lease_expires_at <= now() and attempts >= 3 order by lease_expires_at limit 100 for update skip locked
    ) update knowledge_ingestion_jobs j set state='failed', error_code='LEASE_EXPIRED', lease_token=null, lease_expires_at=null, updated_at=now() from expired where j.id=expired.id`);
    const token = randomUUID();
    const rows = await database.execute(sql`with candidate as (
      select j.id from knowledge_ingestion_jobs j join knowledge_sources s on s.id=j.source_id
      where j.pipeline_version=${PIPELINE_VERSION} and s.deleted_at is null and s.version=j.source_version and j.attempts < 3
      and ((j.state='queued' and j.next_attempt_at<=now()) or (j.state='processing' and j.lease_expires_at<=now()))
      order by j.next_attempt_at,j.created_at,j.id limit 1 for update of j skip locked
    ), claimed as (
      update knowledge_ingestion_jobs j set state='processing', attempts=j.attempts+1, lease_token=${token}::uuid, lease_expires_at=now()+interval '120 seconds', updated_at=now()
      from candidate c where j.id=c.id returning j.*
    ) select j.id, j.source_id as "sourceId", j.source_version as "sourceVersion", j.lease_token as "leaseToken", j.attempts,
      s.kind, r.title, r.body, r.filename, r.media_type as "mediaType", r.blob_key as "blobKey", r.content_hash as "contentHash"
      from claimed j join knowledge_sources s on s.id=j.source_id join knowledge_source_versions r on r.source_id=j.source_id and r.version=j.source_version`);
    return (rows[0] as unknown as ClaimedJob | undefined) ?? null;
  }

  async recordScan(job: ClaimedJob, state: "clean" | "not_required") {
    if (
      (job.kind === "document" && state !== "clean") ||
      (job.kind === "note" && state !== "not_required")
    )
      return false;
    const updated = await database
      .update(jobs)
      .set({ scanState: state, updatedAt: new Date() })
      .where(lease(job))
      .returning({ id: jobs.id });
    return updated.length > 0;
  }

  async publish(job: ClaimedJob, chunks: PassageInput[]) {
    if (
      !chunks.length ||
      chunks.length > 2000 ||
      chunks.some(
        (chunk, i) =>
          chunk.ordinal !== i ||
          !chunk.text.trim() ||
          chunk.locator.length > 500,
      ) ||
      chunks.reduce((n, chunk) => n + chunk.text.length, 0) > 600000
    )
      throw new KnowledgeError(422, "Invalid extracted passages");
    return database.transaction(async (tx) => {
      const [source] = await tx
        .select()
        .from(sources)
        .where(eq(sources.id, job.sourceId))
        .for("update");
      if (!source || source.deletedAt || source.version !== job.sourceVersion)
        return false;
      const [current] = await tx
        .select()
        .from(jobs)
        .where(lease(job))
        .for("update");
      if (
        !current ||
        current.scanState !==
          (source.kind === "note" ? "not_required" : "clean")
      )
        return false;
      const [infected] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .innerJoin(
          revisions,
          and(
            eq(revisions.sourceId, jobs.sourceId),
            eq(revisions.version, jobs.sourceVersion),
          ),
        )
        .where(
          and(
            eq(jobs.sourceId, job.sourceId),
            eq(jobs.scanState, "infected"),
            eq(revisions.contentHash, job.contentHash),
          ),
        )
        .limit(1);
      if (infected) {
        await tx
          .update(jobs)
          .set({
            state: "blocked",
            scanState: "infected",
            errorCode: "MALWARE_DETECTED",
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(eq(jobs.id, current.id));
        await tx
          .update(sources)
          .set({ activeIndexJobId: null })
          .where(eq(sources.id, source.id));
        return false;
      }
      for (let offset = 0; offset < chunks.length; offset += 100)
        await tx
          .insert(passages)
          .values(
            chunks
              .slice(offset, offset + 100)
              .map((chunk) => ({ ...chunk, jobId: job.id })),
          );
      await tx
        .update(jobs)
        .set({
          state: "ready",
          errorCode: null,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(eq(jobs.id, job.id));
      await tx
        .update(sources)
        .set({ activeIndexJobId: job.id })
        .where(eq(sources.id, job.sourceId));
      return true;
    });
  }

  async fail(
    job: ClaimedJob,
    code: string,
    retryable: boolean,
    infected = false,
  ) {
    const knownCodes = [
      "SCANNER_UNAVAILABLE",
      "MALWARE_DETECTED",
      "NO_TEXT",
      "EXTRACTION_LIMIT",
      "EXTRACTION_FAILED",
      "CONTENT_MISMATCH",
      "STORAGE_UNAVAILABLE",
      "LEASE_EXPIRED",
    ];
    const errorCode = infected
      ? "MALWARE_DETECTED"
      : knownCodes.includes(code)
        ? code
        : "EXTRACTION_FAILED";
    const blocked = infected || errorCode === "MALWARE_DETECTED";
    const retry = !blocked && retryable && job.attempts < 3;
    await database.transaction(async (tx) => {
      // Every operation taking both locks follows source -> job order.
      const [source] = await tx
        .select()
        .from(sources)
        .where(eq(sources.id, job.sourceId))
        .for("update");
      if (!source || source.deletedAt) return;
      if (blocked) {
        // A malicious immutable original stays malicious after metadata edits or
        // lease expiry. The trusted scanner result is evidence about its bytes,
        // independent of whether this worker still has permission to publish.
        const [original] = await tx
          .select({ contentHash: revisions.contentHash })
          .from(jobs)
          .innerJoin(
            revisions,
            and(
              eq(revisions.sourceId, jobs.sourceId),
              eq(revisions.version, jobs.sourceVersion),
            ),
          )
          .where(
            and(
              eq(jobs.id, job.id),
              eq(jobs.sourceId, job.sourceId),
              eq(jobs.sourceVersion, job.sourceVersion),
            ),
          )
          .limit(1);
        if (!original || original.contentHash !== job.contentHash) return;
        await tx
          .update(jobs)
          .set({
            state: "blocked",
            scanState: "infected",
            errorCode: "MALWARE_DETECTED",
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(jobs.sourceId, source.id),
              sql`exists (select 1 from ${revisions} r where r.source_id=${jobs.sourceId} and r.version=${jobs.sourceVersion} and r.content_hash=${original.contentHash})`,
            ),
          );
        await tx
          .update(sources)
          .set({ activeIndexJobId: null })
          .where(eq(sources.id, source.id));
        return;
      }
      if (source.version !== job.sourceVersion) return;
      await tx
        .update(jobs)
        .set({
          state: retry ? "queued" : "failed",
          errorCode,
          nextAttemptAt: new Date(Date.now() + 5000 * 2 ** (job.attempts - 1)),
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(lease(job));
    });
  }

  async search(
    actor: Actor,
    query: string,
    kind?: SourceKind,
  ): Promise<SearchHit[]> {
    query = query.trim();
    if (!query || query.length > 300)
      throw new KnowledgeError(
        400,
        "Search must contain between 1 and 300 characters",
      );
    const vector = sql`to_tsvector('english', ${passages.text})`;
    const terms = sql`websearch_to_tsquery('english', ${query})`;
    return database
      .select(hitColumns)
      .from(sources)
      .innerJoin(
        jobs,
        and(
          eq(jobs.id, sources.activeIndexJobId),
          eq(jobs.sourceId, sources.id),
          eq(jobs.state, "ready"),
        ),
      )
      .innerJoin(passages, eq(passages.jobId, jobs.id))
      .where(
        and(
          readable(actor),
          kind ? eq(sources.kind, kind) : undefined,
          sql`${vector} @@ ${terms}`,
          noInfectedContent,
        ),
      )
      .orderBy(
        sql`ts_rank(${vector}, ${terms}) desc`,
        sources.id,
        passages.ordinal,
      )
      .limit(50);
  }

  async passage(actor: Actor, sourceId: string, passageId: string) {
    const [result] = await database
      .select({ ...hitColumns, text: passages.text })
      .from(sources)
      .innerJoin(
        jobs,
        and(eq(jobs.sourceId, sources.id), eq(jobs.state, "ready")),
      )
      .innerJoin(passages, eq(passages.jobId, jobs.id))
      .where(
        and(
          readable(actor),
          eq(sources.id, sourceId),
          eq(passages.id, passageId),
          sql`not exists (select 1 from knowledge_ingestion_jobs infected where infected.source_id = ${sources.id} and infected.source_version = ${sources.version} and infected.scan_state = 'infected')`,
          noInfectedContent,
        ),
      )
      .limit(1);
    return result ?? null;
  }

  async retry(actor: Actor, sourceId: string, expectedVersion: number) {
    await database.transaction(async (tx) => {
      const [source] = await tx
        .select()
        .from(sources)
        .where(
          and(
            eq(sources.id, sourceId),
            eq(sources.firmId, actor.firmId),
            eq(sources.createdBy, actor.userId),
            isNull(sources.deletedAt),
          ),
        )
        .for("update");
      if (!source) throw new KnowledgeError(404, "Source not found");
      if (source.version !== expectedVersion)
        throw new KnowledgeError(
          409,
          "Source has changed; refresh and try again",
        );
      const [current] = await tx
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.sourceId, sourceId),
            eq(jobs.sourceVersion, expectedVersion),
            eq(jobs.pipelineVersion, PIPELINE_VERSION),
          ),
        )
        .for("update");
      if (!current) {
        await enqueueSource(tx, sourceId, expectedVersion, source.kind);
        return;
      }
      if (current.scanState === "infected" || current.state === "blocked")
        throw new KnowledgeError(409, "Blocked documents cannot be retried");
      if (["queued", "processing", "ready"].includes(current.state)) return;
      await tx
        .update(jobs)
        .set({
          state: "queued",
          attempts: 0,
          errorCode: null,
          leaseToken: null,
          leaseExpiresAt: null,
          nextAttemptAt: new Date(),
          updatedAt: new Date(),
          scanState: source.kind === "note" ? "not_required" : "pending",
        })
        .where(eq(jobs.id, current.id));
    });
  }

  async isClean(actor: Actor, sourceId: string, version: number) {
    const result = await database.execute(sql`select 1 from ${sources} s
      join ${revisions} target on target.source_id=s.id and target.version=${version}
      where s.id=${sourceId}::uuid and s.firm_id=${actor.firmId}::uuid and s.deleted_at is null and (s.visibility='firm' or s.created_by=${actor.userId}::uuid)
      and exists (select 1 from ${jobs} j join ${revisions} r on r.source_id=j.source_id and r.version=j.source_version where j.source_id=s.id and r.content_hash=target.content_hash and j.scan_state='clean')
      and not exists (select 1 from ${jobs} j join ${revisions} r on r.source_id=j.source_id and r.version=j.source_version where j.source_id=s.id and r.content_hash=target.content_hash and j.scan_state='infected') limit 1`);
    return result.length > 0;
  }
}
