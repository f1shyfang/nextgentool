import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { database as sharedDatabase } from "../../users/infrastructure/database";
import * as userSchema from "../../users/infrastructure/schema";
import type {
  ClaimedJob,
  IngestionStore,
  KnowledgeIndex,
} from "../domain/processing";
import type { Actor } from "../domain/source";
import {
  knowledgeIngestionJobs as jobs,
  knowledgeSourceVersions as revisions,
  knowledgeSources as sources,
} from "./schema";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
describe.skipIf(!testDatabaseUrl)(
  "Knowledge ingestion PostgreSQL integration",
  () => {
    let client: ReturnType<typeof postgres>;
    let admin: ReturnType<typeof postgres>;
    const schema = `knowledge_ingestion_test_${randomUUID().replaceAll("-", "")}`;
    let db: typeof sharedDatabase;
    let store: IngestionStore & KnowledgeIndex;
    let enqueue: typeof import("./ingestion-store").enqueueSource;
    let enrich: typeof import("./ingestion-store").enrichSources;
    const ids: string[] = [];
    const author: Actor = { firmId: randomUUID(), userId: randomUUID() };
    const colleague: Actor = { firmId: author.firmId, userId: randomUUID() };
    const outsider: Actor = { firmId: randomUUID(), userId: randomUUID() };

    beforeAll(async () => {
      const url = new URL(testDatabaseUrl ?? "");
      if (
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        !url.pathname.endsWith("_test")
      )
        throw new Error(
          "Ingestion tests require a local database ending in _test",
        );
      admin = postgres(url.toString(), { onnotice: () => {} });
      await admin`CREATE SCHEMA ${admin(schema)}`;
      url.searchParams.set("options", `-c search_path=${schema}`);
      client = postgres(url.toString(), { max: 5 });
      for (const migrationName of [
        "0004_knowledge_library.sql",
        "0006_knowledge_ingestion.sql",
      ]) {
        const migration = await readFile(
          new URL(`../../../../drizzle/${migrationName}`, import.meta.url),
          "utf8",
        );
        for (const statement of migration.split("--> statement-breakpoint")) {
          if (statement.trim())
            await client.unsafe(
              statement.replaceAll('"public".', `"${schema}".`),
            );
        }
      }
      db = drizzle(client, { schema: userSchema });
      vi.doMock("../../users/infrastructure/database", () => ({
        database: db,
      }));
      const module = await import("./ingestion-store");
      store = new module.DrizzleIngestionStore();
      enqueue = module.enqueueSource;
      enrich = module.enrichSources;
    });

    afterAll(async () => {
      await client?.end();
      try {
        if (admin) await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
      } finally {
        await admin?.end();
        vi.doUnmock("../../users/infrastructure/database");
      }
    });

    async function fixture(kind: "note" | "document" = "note") {
      const id = randomUUID();
      ids.push(id);
      const now = new Date();
      await db.transaction(async (tx) => {
        await tx.insert(sources).values({
          id,
          firmId: author.firmId,
          createdBy: author.userId,
          kind,
          title: "Indexed source",
          visibility: "private",
          status: kind === "note" ? "saved" : "uploaded",
          version: 1,
          createdAt: now,
          updatedAt: now,
          createFingerprint: randomUUID(),
        });
        await tx.insert(revisions).values({
          sourceId: id,
          version: 1,
          title: "Indexed source",
          body: kind === "note" ? "quasar original" : null,
          blobKey: kind === "document" ? "private/object" : null,
          contentHash: randomUUID(),
          createdAt: now,
          createdBy: author.userId,
        });
        await enqueue(tx, id, 1, kind);
        // Prioritize this fixture without assuming no other integration suite is running.
        await tx
          .update(jobs)
          .set({ nextAttemptAt: new Date("2000-01-01") })
          .where(eq(jobs.sourceId, id));
      });
      return id;
    }

    async function claimSource(sourceId: string) {
      const job = await store.claim();
      expect(job?.sourceId).toBe(sourceId);
      return job as ClaimedJob;
    }

    it("publishes atomically, enforces current permissions and preserves cited historical passages", async () => {
      const id = await fixture();
      const [first, second] = await Promise.all([store.claim(), store.claim()]);
      const claimed = [first, second].filter((job) => job?.sourceId === id);
      expect(claimed).toHaveLength(1);
      const job = claimed[0] as ClaimedJob;
      expect(job.body).toBe("quasar original");
      expect(await store.search(author, "quasar")).toEqual([]);
      await expect(store.publish(job, [])).rejects.toThrow(
        "Invalid extracted passages",
      );
      expect(
        await store.publish(job, [
          { ordinal: 0, locator: "Note · 1", text: "quasar original" },
        ]),
      ).toBe(true);
      const hits = await store.search(author, "quasar");
      const hit = hits.find((item) => item.sourceId === id);
      expect(hit?.sourceVersion).toBe(1);
      if (!hit) throw new Error("Expected indexed passage");
      expect(await store.search(colleague, "quasar")).toEqual([]);
      expect(await store.search(outsider, "quasar")).toEqual([]);
      expect(await store.search(author, "quasar", "document")).toEqual([]);
      expect(await store.passage(colleague, id, hit.passageId)).toBeNull();
      await db
        .update(sources)
        .set({ visibility: "firm" })
        .where(eq(sources.id, id));
      expect(
        (await store.search(colleague, "quasar")).some(
          (item) => item.sourceId === id,
        ),
      ).toBe(true);

      await db.transaction(async (tx) => {
        await tx
          .update(sources)
          .set({ version: 2, title: "Current title" })
          .where(eq(sources.id, id));
        await tx.insert(revisions).values({
          sourceId: id,
          version: 2,
          title: "Current title",
          body: "nebula updated",
          contentHash: randomUUID(),
          createdAt: new Date(),
          createdBy: author.userId,
        });
        await enqueue(tx, id, 2, "note");
        await tx
          .update(jobs)
          .set({ nextAttemptAt: new Date("1999-01-01") })
          .where(eq(jobs.sourceId, id));
      });
      const oldHits = await store.search(author, "quasar");
      expect(oldHits.find((item) => item.sourceId === id)).toMatchObject({
        title: "Current title",
        sourceVersion: 1,
        currentVersion: 2,
      });
      const [source] = await db
        .select()
        .from(sources)
        .where(eq(sources.id, id));
      expect((await enrich(db, [source]))[0].processing).toMatchObject({
        state: "queued",
        indexedVersion: 1,
      });
      const updated = await claimSource(id);
      expect(
        await store.publish(updated, [
          { ordinal: 0, locator: "Note · 1", text: "nebula updated" },
        ]),
      ).toBe(true);
      expect(
        (await store.search(author, "quasar")).some(
          (item) => item.sourceId === id,
        ),
      ).toBe(false);
      expect((await store.passage(author, id, hit.passageId))?.text).toBe(
        "quasar original",
      );
      await db
        .update(sources)
        .set({ deletedAt: new Date() })
        .where(eq(sources.id, id));
      expect(await store.passage(author, id, hit.passageId)).toBeNull();
      expect(
        (await store.search(author, "nebula")).some(
          (item) => item.sourceId === id,
        ),
      ).toBe(false);
    });

    it("requires a clean scan, keeps clean download evidence on extraction failure, and blocks infected retries", async () => {
      const id = await fixture("document");
      const job = await claimSource(id);
      expect(
        await store.publish(job, [
          { ordinal: 0, locator: "Page 1", text: "starlight" },
        ]),
      ).toBe(false);
      expect(await store.isClean(author, id, 1)).toBe(false);
      expect(await store.recordScan(job, "not_required")).toBe(false);
      expect(await store.recordScan(job, "clean")).toBe(true);
      await store.fail(job, "NO_TEXT", false);
      expect(await store.isClean(author, id, 1)).toBe(true);
      expect(await store.isClean(colleague, id, 1)).toBe(false);
      await expect(store.retry(outsider, id, 1)).rejects.toMatchObject({
        status: 404,
      });
      await store.retry(author, id, 1);
      const [retry] = await db.select().from(jobs).where(eq(jobs.sourceId, id));
      expect(retry).toMatchObject({
        state: "queued",
        attempts: 0,
        scanState: "pending",
        errorCode: null,
      });
      await db
        .update(jobs)
        .set({ nextAttemptAt: new Date("1998-01-01") })
        .where(eq(jobs.sourceId, id));
      const infected = await claimSource(id);
      await store.fail(infected, "MALWARE_DETECTED", true);
      expect(await store.isClean(author, id, 1)).toBe(false);
      await expect(store.retry(author, id, 1)).rejects.toMatchObject({
        status: 409,
      });
      expect(
        await store.publish(infected, [
          { ordinal: 0, locator: "Page 1", text: "starlight" },
        ]),
      ).toBe(false);
    });

    it("revokes old indexed passages and all matching downloads after a new infected verdict", async () => {
      const id = await fixture("document");
      const clean = await claimSource(id);
      expect(await store.recordScan(clean, "clean")).toBe(true);
      expect(
        await store.publish(clean, [
          {
            ordinal: 0,
            locator: "Page 1",
            text: "xylophonic malware regression",
          },
        ]),
      ).toBe(true);
      const hit = (await store.search(author, "xylophonic")).find(
        (item) => item.sourceId === id,
      );
      if (!hit) throw new Error("Expected clean indexed document");
      await db.transaction(async (tx) => {
        await tx.update(sources).set({ version: 2 }).where(eq(sources.id, id));
        await tx.insert(revisions).values({
          sourceId: id,
          version: 2,
          title: "Retitled document",
          contentHash: clean.contentHash,
          blobKey: clean.blobKey,
          createdAt: new Date(),
          createdBy: author.userId,
        });
        await enqueue(tx, id, 2, "document");
        await tx
          .update(jobs)
          .set({ nextAttemptAt: new Date("1995-01-01") })
          .where(eq(jobs.sourceId, id));
      });
      expect(await store.isClean(author, id, 2)).toBe(true);
      const infected = await claimSource(id);
      await store.fail(infected, "MALWARE_DETECTED", false, true);
      expect(
        (await store.search(author, "xylophonic")).some(
          (item) => item.sourceId === id,
        ),
      ).toBe(false);
      expect(await store.passage(author, id, hit.passageId)).toBeNull();
      expect(await store.isClean(author, id, 1)).toBe(false);
      expect(await store.isClean(author, id, 2)).toBe(false);
      const [source] = await db
        .select()
        .from(sources)
        .where(eq(sources.id, id));
      expect(source.activeIndexJobId).toBeNull();
      // A metadata edit cannot erase evidence when a later scan changes its verdict.
      await db.transaction(async (tx) => {
        await tx.update(sources).set({ version: 3 }).where(eq(sources.id, id));
        await tx.insert(revisions).values({
          sourceId: id,
          version: 3,
          title: "Retitled again",
          contentHash: clean.contentHash,
          blobKey: clean.blobKey,
          createdAt: new Date(),
          createdBy: author.userId,
        });
        await enqueue(tx, id, 3, "document");
      });
      const changedVerdict = await claimSource(id);
      expect(await store.recordScan(changedVerdict, "clean")).toBe(true);
      expect(
        await store.publish(changedVerdict, [
          {
            ordinal: 0,
            locator: "Page 1",
            text: "xylophonic malware regression",
          },
        ]),
      ).toBe(false);
      const [blocked] = await db
        .select()
        .from(jobs)
        .where(eq(jobs.id, changedVerdict.id));
      expect(blocked).toMatchObject({
        state: "blocked",
        scanState: "infected",
        errorCode: "MALWARE_DETECTED",
        leaseToken: null,
      });
      expect(await store.isClean(author, id, 3)).toBe(false);
      expect(
        (await store.search(author, "xylophonic")).some(
          (item) => item.sourceId === id,
        ),
      ).toBe(false);
      // Even an inconsistent legacy active pointer must not expose known infected text.
      await db
        .update(sources)
        .set({ activeIndexJobId: clean.id })
        .where(eq(sources.id, id));
      expect(
        (await store.search(author, "xylophonic")).some(
          (item) => item.sourceId === id,
        ),
      ).toBe(false);
      expect(await store.passage(author, id, hit.passageId)).toBeNull();
    });

    it("persists late malware evidence after metadata supersession and invalidates every matching generation", async () => {
      const id = await fixture("document");
      const ready = await claimSource(id);
      await store.recordScan(ready, "clean");
      await store.publish(ready, [
        {
          ordinal: 0,
          locator: "Page 1",
          text: "lateverdict security regression",
        },
      ]);
      async function editMetadata(version: number) {
        await db.transaction(async (tx) => {
          await tx.update(sources).set({ version }).where(eq(sources.id, id));
          await tx.insert(revisions).values({
            sourceId: id,
            version,
            title: "Retitled",
            contentHash: ready.contentHash,
            blobKey: ready.blobKey,
            createdAt: new Date(),
            createdBy: author.userId,
          });
          await enqueue(tx, id, version, "document");
        });
      }
      await editMetadata(2);
      const scanning = await claimSource(id);
      await editMetadata(3);
      await store.fail(
        { ...scanning, contentHash: "wrong hash" },
        "MALWARE_DETECTED",
        false,
      );
      expect(await store.isClean(author, id, 1)).toBe(true);
      await store.fail(scanning, "MALWARE_DETECTED", false);
      const generations = await db
        .select()
        .from(jobs)
        .where(eq(jobs.sourceId, id));
      expect(generations).toHaveLength(3);
      for (const generation of generations)
        expect(generation).toMatchObject({
          state: "blocked",
          scanState: "infected",
          leaseToken: null,
        });
      for (const version of [1, 2, 3])
        expect(await store.isClean(author, id, version)).toBe(false);
      const [source] = await db
        .select()
        .from(sources)
        .where(eq(sources.id, id));
      expect(source.activeIndexJobId).toBeNull();
      expect(
        (await store.search(author, "lateverdict")).some(
          (hit) => hit.sourceId === id,
        ),
      ).toBe(false);
      expect(await store.recordScan(scanning, "clean")).toBe(false);
    });

    it("preserves an expired worker's malware verdict after another worker acquires its lease", async () => {
      const id = await fixture("document");
      const old = await claimSource(id);
      await db
        .update(jobs)
        .set({ leaseExpiresAt: new Date("2000-01-01") })
        .where(eq(jobs.id, old.id));
      const reclaimed = await claimSource(id);
      expect(reclaimed.leaseToken).not.toBe(old.leaseToken);
      expect(await store.recordScan(reclaimed, "clean")).toBe(true);
      await store.fail(old, "MALWARE_DETECTED", false);
      expect(await store.recordScan(reclaimed, "clean")).toBe(false);
      expect(
        await store.publish(reclaimed, [
          { ordinal: 0, locator: "Page 1", text: "unsafe" },
        ]),
      ).toBe(false);
      const [blocked] = await db.select().from(jobs).where(eq(jobs.id, old.id));
      expect(blocked).toMatchObject({
        state: "blocked",
        scanState: "infected",
        leaseToken: null,
      });
      expect(await store.isClean(author, id, 1)).toBe(false);
    });

    it("rejects stale leases and superseded revisions and exhausts interrupted jobs", async () => {
      const id = await fixture();
      const original = await claimSource(id);
      await db
        .update(jobs)
        .set({ leaseExpiresAt: new Date("2000-01-01") })
        .where(eq(jobs.id, original.id));
      const reclaimed = await claimSource(id);
      expect(reclaimed.leaseToken).not.toBe(original.leaseToken);
      expect(reclaimed.attempts).toBe(2);
      expect(await store.recordScan(original, "not_required")).toBe(false);
      await store.fail(original, "NO_TEXT", false);
      expect(
        await store.publish(original, [
          { ordinal: 0, locator: "Note", text: "stale" },
        ]),
      ).toBe(false);
      await store.fail(reclaimed, "STORAGE_UNAVAILABLE", true);
      const [scheduled] = await db
        .select()
        .from(jobs)
        .where(eq(jobs.id, original.id));
      expect(scheduled.state).toBe("queued");
      expect(scheduled.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
      await db
        .update(jobs)
        .set({ nextAttemptAt: new Date("1998-01-01") })
        .where(eq(jobs.id, original.id));
      const last = await claimSource(id);
      expect(last.attempts).toBe(3);
      await db
        .update(jobs)
        .set({ leaseExpiresAt: new Date("2000-01-01") })
        .where(eq(jobs.id, last.id));
      await store.claim();
      const [exhausted] = await db
        .select()
        .from(jobs)
        .where(eq(jobs.id, last.id));
      expect(exhausted).toMatchObject({
        state: "failed",
        errorCode: "LEASE_EXPIRED",
        leaseToken: null,
      });
      await store.retry(author, id, 1);
      await db
        .update(jobs)
        .set({ nextAttemptAt: new Date("1997-01-01") })
        .where(eq(jobs.id, last.id));
      const stale = await claimSource(id);
      await db.transaction(async (tx) => {
        await tx.update(sources).set({ version: 2 }).where(eq(sources.id, id));
        await tx.insert(revisions).values({
          sourceId: id,
          version: 2,
          title: "New",
          body: "new",
          contentHash: randomUUID(),
          createdAt: new Date(),
          createdBy: author.userId,
        });
        await enqueue(tx, id, 2, "note");
      });
      expect(
        await store.publish(stale, [
          { ordinal: 0, locator: "Note", text: "obsolete" },
        ]),
      ).toBe(false);
      expect(await store.recordScan(stale, "not_required")).toBe(false);
      const [superseded] = await db
        .select()
        .from(jobs)
        .where(eq(jobs.id, stale.id));
      expect(superseded.state).toBe("superseded");
      await expect(store.retry(author, id, 1)).rejects.toMatchObject({
        status: 409,
      });
      await db
        .update(jobs)
        .set({ nextAttemptAt: new Date("1996-01-01") })
        .where(eq(jobs.sourceId, id));
      const deletedJob = await claimSource(id);
      await db
        .update(sources)
        .set({ deletedAt: new Date() })
        .where(eq(sources.id, id));
      await expect(store.retry(author, id, 2)).rejects.toMatchObject({
        status: 404,
      });
      expect(await store.recordScan(deletedJob, "not_required")).toBe(false);
      expect(
        await store.publish(deletedJob, [
          { ordinal: 0, locator: "Note", text: "deleted" },
        ]),
      ).toBe(false);
    });
  },
);
