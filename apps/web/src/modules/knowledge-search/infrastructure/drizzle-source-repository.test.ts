import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  Actor,
  Source,
  SourceRepository,
  SourceRevision,
  SourceUpdate,
} from "../domain/source";
import {
  knowledgeAuditEvents,
  knowledgeSources,
  knowledgeSourceVersions,
} from "./schema";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

// Integration runs are explicitly opt-in and cannot target a remote database.
describe.skipIf(!testDatabaseUrl)(
  "DrizzleSourceRepository PostgreSQL integration",
  () => {
    let client: ReturnType<typeof postgres>;
    let db: ReturnType<typeof drizzle>;
    let repository: SourceRepository;
    const sourceIds: string[] = [];
    const author: Actor = { firmId: randomUUID(), userId: randomUUID() };
    const colleague: Actor = { firmId: author.firmId, userId: randomUUID() };
    const outsider: Actor = { firmId: randomUUID(), userId: randomUUID() };

    beforeAll(async () => {
      const url = new URL(testDatabaseUrl ?? "");
      if (
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        !url.pathname.endsWith("_test")
      ) {
        throw new Error(
          "Repository integration requires a local database ending in _test",
        );
      }
      client = postgres(url.toString(), { max: 5 });
      db = drizzle(client);
      vi.doMock("../../users/infrastructure/database", () => ({
        database: db,
      }));
      const { DrizzleSourceRepository } = await import(
        "./drizzle-source-repository"
      );
      repository = new DrizzleSourceRepository();
    });

    afterAll(async () => {
      try {
        if (db && sourceIds.length > 0) {
          await db
            .delete(knowledgeSourceVersions)
            .where(inArray(knowledgeSourceVersions.sourceId, sourceIds));
          await db
            .delete(knowledgeAuditEvents)
            .where(inArray(knowledgeAuditEvents.sourceId, sourceIds));
          await db
            .delete(knowledgeSources)
            .where(inArray(knowledgeSources.id, sourceIds));
        }
      } finally {
        await client?.end();
        vi.doUnmock("../../users/infrastructure/database");
      }
    });

    function fixture(visibility: "private" | "firm" = "private") {
      const id = randomUUID();
      sourceIds.push(id);
      const now = new Date();
      const source: Source = {
        id,
        firmId: author.firmId,
        createdBy: author.userId,
        kind: "note",
        title: "Original note",
        visibility,
        status: "saved",
        version: 1,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        createFingerprint: randomUUID(),
      };
      const revision: SourceRevision = {
        version: 1,
        title: source.title,
        body: "Private source content",
        filename: null,
        mediaType: null,
        byteSize: null,
        blobKey: null,
        contentHash: randomUUID(),
        createdAt: now,
        createdBy: author.userId,
      };
      return { source, revision };
    }

    function edit(
      revision: SourceRevision,
      actor = author,
      title = "Updated note",
    ): SourceUpdate {
      return {
        title,
        visibility: "firm",
        revision: {
          ...revision,
          version: revision.version + 1,
          title,
          body: `Content for ${title}`,
          contentHash: randomUUID(),
          createdAt: new Date(),
          createdBy: actor.userId,
        },
      };
    }

    async function events(id: string) {
      return db
        .select()
        .from(knowledgeAuditEvents)
        .where(eq(knowledgeAuditEvents.sourceId, id));
    }

    it("enforces firm and private visibility on list and detail, including revision access", async () => {
      const privateNote = fixture();
      const sharedNote = fixture("firm");
      await repository.create(privateNote.source, privateNote.revision);
      await repository.create(sharedNote.source, sharedNote.revision);
      expect(
        (await repository.list(author)).map((source) => source.id),
      ).toEqual(
        expect.arrayContaining([privateNote.source.id, sharedNote.source.id]),
      );
      const colleagueIds = (await repository.list(colleague)).map(
        (source) => source.id,
      );
      expect(colleagueIds).toContain(sharedNote.source.id);
      expect(colleagueIds).not.toContain(privateNote.source.id);
      expect(await repository.get(colleague, privateNote.source.id)).toBeNull();
      expect(
        (await repository.get(colleague, sharedNote.source.id))?.revisions[0]
          ?.body,
      ).toBe(sharedNote.revision.body);
      expect(await repository.get(outsider, sharedNote.source.id)).toBeNull();
      expect(await repository.list(outsider)).toEqual([]);
    });

    it("hides author-only mutations and deletion access from colleagues and other firms", async () => {
      const { source, revision } = fixture("firm");
      await repository.create(source, revision);
      for (const actor of [colleague, outsider]) {
        await expect(
          repository.update(actor, source.id, 1, edit(revision, actor)),
        ).rejects.toMatchObject({ status: 404 });
        await expect(
          repository.delete(actor, source.id, 1),
        ).rejects.toMatchObject({ status: 404 });
        expect(await repository.getForDeletion(actor, source.id)).toBeNull();
        await expect(
          repository.purgeContent(actor, source.id),
        ).rejects.toMatchObject({ status: 404 });
      }
      expect((await repository.get(author, source.id))?.version).toBe(1);
      expect(await events(source.id)).toHaveLength(1);
    });

    it("creates idempotently without duplicate revisions or audits and rejects conflicting identities", async () => {
      const { source, revision } = fixture();
      const results = await Promise.all([
        repository.create(source, revision),
        repository.create(source, revision),
      ]);
      expect(results.map((result) => result.id)).toEqual([
        source.id,
        source.id,
      ]);
      expect((await repository.get(author, source.id))?.revisions).toHaveLength(
        1,
      );
      expect(await events(source.id)).toHaveLength(1);
      for (const conflicting of [
        { ...source, createFingerprint: randomUUID() },
        { ...source, createdBy: colleague.userId },
        { ...source, firmId: outsider.firmId },
      ]) {
        await expect(
          repository.create(conflicting, revision),
        ).rejects.toMatchObject({
          status: 409,
          message: "Source could not be created with this identifier",
        });
      }
    });

    it("rolls back source and audit insertion if a revision fails its database constraint", async () => {
      const { source, revision } = fixture();
      await expect(
        repository.create(source, { ...revision, byteSize: -1 }),
      ).rejects.toThrow();
      expect(await repository.get(author, source.id)).toBeNull();
      expect(await events(source.id)).toEqual([]);
    });

    it("allows exactly one concurrent expected-version edit and preserves ordered history", async () => {
      const { source, revision } = fixture();
      await repository.create(source, revision);
      const updates = [
        edit(revision, author, "First contender"),
        edit(revision, author, "Second contender"),
      ];
      const results = await Promise.allSettled(
        updates.map((update) =>
          repository.update(author, source.id, 1, update),
        ),
      );
      expect(
        results.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      const failed = results.find((result) => result.status === "rejected");
      expect(failed).toMatchObject({
        status: "rejected",
        reason: { status: 409 },
      });
      const saved = await repository.get(author, source.id);
      expect(saved?.version).toBe(2);
      expect(saved?.revisions.map((entry) => entry.version)).toEqual([2, 1]);
      expect(saved?.revisions[1]?.body).toBe(revision.body);
      expect(saved?.revisions[0]?.title).toBe(saved?.title);
      expect(await events(source.id)).toHaveLength(2);
    });

    it("tombstones once, permits cleanup retries, and purges content without removing audits", async () => {
      const { source, revision } = fixture("firm");
      await repository.create(source, revision);
      await expect(
        repository.purgeContent(author, source.id),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        repository.delete(author, source.id, 2),
      ).rejects.toMatchObject({ status: 409 });
      await repository.delete(author, source.id, 1);
      await repository.delete(author, source.id, 1);
      expect(await repository.get(author, source.id)).toBeNull();
      expect(
        (await repository.list(author)).map((entry) => entry.id),
      ).not.toContain(source.id);
      const tombstone = await repository.getForDeletion(author, source.id);
      expect(tombstone?.deletedAt).toBeInstanceOf(Date);
      expect(tombstone?.version).toBe(1);
      expect(tombstone?.revisions).toHaveLength(1);
      await expect(repository.create(source, revision)).rejects.toMatchObject({
        status: 409,
      });
      await expect(
        repository.update(author, source.id, 1, edit(revision)),
      ).rejects.toMatchObject({ status: 404 });
      await repository.purgeContent(author, source.id);
      await repository.purgeContent(author, source.id);
      const purged = await repository.getForDeletion(author, source.id);
      expect(purged).toMatchObject({
        title: "Deleted source",
        createFingerprint: "deleted",
        revisions: [],
      });
      expect(
        (await events(source.id)).map((event) => event.action).sort(),
      ).toEqual(["created", "deleted"]);
    });
  },
);
