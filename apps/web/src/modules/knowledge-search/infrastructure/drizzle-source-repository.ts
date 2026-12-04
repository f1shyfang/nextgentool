import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { database } from "../../users/infrastructure/database";
import {
  type Actor,
  KnowledgeError,
  type Source,
  type SourceDetail,
  type SourceRepository,
  type SourceRevision,
  type SourceUpdate,
} from "../domain/source";
import { enqueueSource, enrichSources } from "./ingestion-store";
import {
  knowledgeAuditEvents,
  knowledgeIngestionJobs,
  knowledgePassages,
  knowledgeSources,
  knowledgeSourceVersions,
} from "./schema";

const readable = (actor: Actor) =>
  and(
    eq(knowledgeSources.firmId, actor.firmId),
    isNull(knowledgeSources.deletedAt),
    or(
      eq(knowledgeSources.visibility, "firm"),
      eq(knowledgeSources.createdBy, actor.userId),
    ),
  );
const editable = (actor: Actor, id: string) =>
  and(
    eq(knowledgeSources.id, id),
    eq(knowledgeSources.firmId, actor.firmId),
    eq(knowledgeSources.createdBy, actor.userId),
    isNull(knowledgeSources.deletedAt),
  );

// Deliberately omit storage row IDs and source IDs from the domain revision.
const revisionColumns = {
  version: knowledgeSourceVersions.version,
  title: knowledgeSourceVersions.title,
  body: knowledgeSourceVersions.body,
  filename: knowledgeSourceVersions.filename,
  mediaType: knowledgeSourceVersions.mediaType,
  byteSize: knowledgeSourceVersions.byteSize,
  blobKey: knowledgeSourceVersions.blobKey,
  contentHash: knowledgeSourceVersions.contentHash,
  createdAt: knowledgeSourceVersions.createdAt,
  createdBy: knowledgeSourceVersions.createdBy,
};

type Transaction = Parameters<Parameters<typeof database.transaction>[0]>[0];
async function detail(
  tx: Transaction | typeof database,
  source: Source,
): Promise<SourceDetail> {
  const revisions = await tx
    .select(revisionColumns)
    .from(knowledgeSourceVersions)
    .where(eq(knowledgeSourceVersions.sourceId, source.id))
    .orderBy(desc(knowledgeSourceVersions.version));
  const [enriched] = await enrichSources(tx, [{ ...source, revisions }]);
  return enriched;
}

async function mutationFailure(
  tx: Transaction,
  actor: Actor,
  id: string,
): Promise<never> {
  const [existing] = await tx
    .select({ id: knowledgeSources.id })
    .from(knowledgeSources)
    .where(editable(actor, id))
    .limit(1);
  if (!existing) throw new KnowledgeError(404, "Source not found");
  throw new KnowledgeError(409, "Source has changed; refresh and try again");
}

export class DrizzleSourceRepository implements SourceRepository {
  async list(actor: Actor): Promise<Source[]> {
    const sources = await database
      .select()
      .from(knowledgeSources)
      .where(readable(actor))
      .orderBy(desc(knowledgeSources.updatedAt), desc(knowledgeSources.id));
    return enrichSources(database, sources);
  }

  async get(actor: Actor, id: string): Promise<SourceDetail | null> {
    // Keep access and revision reads on one snapshot so a visibility change or
    // deletion cannot race the second query.
    return database.transaction(
      async (tx) => {
        const [source] = await tx
          .select()
          .from(knowledgeSources)
          .where(and(eq(knowledgeSources.id, id), readable(actor)))
          .limit(1);
        return source ? detail(tx, source) : null;
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async getForDeletion(actor: Actor, id: string): Promise<SourceDetail | null> {
    return database.transaction(
      async (tx) => {
        const [source] = await tx
          .select()
          .from(knowledgeSources)
          .where(
            and(
              eq(knowledgeSources.id, id),
              eq(knowledgeSources.firmId, actor.firmId),
              eq(knowledgeSources.createdBy, actor.userId),
            ),
          )
          .limit(1);
        return source ? detail(tx, source) : null;
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async create(
    source: Source,
    revision: SourceRevision,
  ): Promise<SourceDetail> {
    if (
      source.version !== 1 ||
      revision.version !== 1 ||
      source.deletedAt !== null
    ) {
      throw new KnowledgeError(409, "Invalid initial source version");
    }
    return database.transaction(async (tx) => {
      const [created] = await tx
        .insert(knowledgeSources)
        .values(source)
        .onConflictDoNothing({ target: knowledgeSources.id })
        .returning();
      if (!created) {
        const [existing] = await tx
          .select()
          .from(knowledgeSources)
          .where(
            and(
              eq(knowledgeSources.id, source.id),
              eq(knowledgeSources.firmId, source.firmId),
              eq(knowledgeSources.createdBy, source.createdBy),
            ),
          )
          .limit(1);
        // One generic conflict also covers IDs owned by a different tenant.
        if (
          !existing ||
          existing.createFingerprint !== source.createFingerprint ||
          existing.deletedAt !== null
        ) {
          throw new KnowledgeError(
            409,
            "Source could not be created with this identifier",
          );
        }
        return detail(tx, existing);
      }
      await tx
        .insert(knowledgeSourceVersions)
        .values({ ...revision, sourceId: source.id });
      await enqueueSource(tx, source.id, source.version, source.kind);
      await tx.insert(knowledgeAuditEvents).values({
        sourceId: source.id,
        firmId: source.firmId,
        actorId: source.createdBy,
        action: "created",
        version: source.version,
        createdAt: source.createdAt,
      });
      return detail(tx, created);
    });
  }

  async update(
    actor: Actor,
    id: string,
    expectedVersion: number,
    update: SourceUpdate,
  ): Promise<SourceDetail> {
    if (
      update.revision.version !== expectedVersion + 1 ||
      update.revision.createdBy !== actor.userId
    ) {
      throw new KnowledgeError(409, "Invalid source revision");
    }
    return database.transaction(async (tx) => {
      const [source] = await tx
        .update(knowledgeSources)
        .set({
          title: update.title,
          visibility: update.visibility,
          version: update.revision.version,
          updatedAt: update.revision.createdAt,
        })
        .where(
          and(
            editable(actor, id),
            eq(knowledgeSources.version, expectedVersion),
          ),
        )
        .returning();
      if (!source) return mutationFailure(tx, actor, id);
      await tx
        .insert(knowledgeSourceVersions)
        .values({ ...update.revision, sourceId: id });
      await enqueueSource(tx, source.id, source.version, source.kind);
      await tx.insert(knowledgeAuditEvents).values({
        sourceId: id,
        firmId: actor.firmId,
        actorId: actor.userId,
        action: "updated",
        version: source.version,
        createdAt: source.updatedAt,
      });
      return detail(tx, source);
    });
  }

  async delete(
    actor: Actor,
    id: string,
    expectedVersion: number,
  ): Promise<void> {
    await database.transaction(async (tx) => {
      const now = new Date();
      const [source] = await tx
        .update(knowledgeSources)
        .set({ deletedAt: now, updatedAt: now, activeIndexJobId: null })
        .where(
          and(
            editable(actor, id),
            eq(knowledgeSources.version, expectedVersion),
          ),
        )
        .returning();
      if (!source) {
        const [deleted] = await tx
          .select()
          .from(knowledgeSources)
          .where(
            and(
              eq(knowledgeSources.id, id),
              eq(knowledgeSources.firmId, actor.firmId),
              eq(knowledgeSources.createdBy, actor.userId),
              eq(knowledgeSources.version, expectedVersion),
            ),
          )
          .limit(1);
        if (deleted?.deletedAt) return;
        return mutationFailure(tx, actor, id);
      }
      await tx
        .update(knowledgeIngestionJobs)
        .set({
          state: "cancelled",
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(eq(knowledgeIngestionJobs.sourceId, id));
      await tx
        .delete(knowledgePassages)
        .where(
          inArray(
            knowledgePassages.jobId,
            tx
              .select({ id: knowledgeIngestionJobs.id })
              .from(knowledgeIngestionJobs)
              .where(eq(knowledgeIngestionJobs.sourceId, id)),
          ),
        );
      await tx.insert(knowledgeAuditEvents).values({
        sourceId: id,
        firmId: actor.firmId,
        actorId: actor.userId,
        action: "deleted",
        version: source.version,
        createdAt: now,
      });
    });
  }

  async purgeContent(actor: Actor, id: string): Promise<void> {
    await database.transaction(async (tx) => {
      // Lock the source while removing versions. Only an already tombstoned
      // source is eligible; live content cannot be purged through this method.
      const [source] = await tx
        .select()
        .from(knowledgeSources)
        .where(
          and(
            eq(knowledgeSources.id, id),
            eq(knowledgeSources.firmId, actor.firmId),
            eq(knowledgeSources.createdBy, actor.userId),
          ),
        )
        .limit(1)
        .for("update");
      if (!source || source.deletedAt === null)
        throw new KnowledgeError(404, "Source not found");
      await tx
        .delete(knowledgeSourceVersions)
        .where(eq(knowledgeSourceVersions.sourceId, id));
      await tx
        .update(knowledgeSources)
        .set({ title: "Deleted source", createFingerprint: "deleted" })
        .where(eq(knowledgeSources.id, id));
    });
  }
}
