import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { env } from "@repo/env/server";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCompanyMergesService } from "../application/merges";
import { createCompanyService } from "../application/service";
import { createSignalReviewsService } from "../application/signal-reviews";
import { createManualSignalsService } from "../application/signals";
import type { JobLease } from "../domain/jobs-types";
import type { Actor } from "../domain/types";
import { createCompanyRepository } from "./repository";

const databaseUrl = env.TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)(
  "PostgreSQL durable company jobs and publication",
  () => {
    const schema = `jobs_test_${randomUUID().replaceAll("-", "")}`;
    const firmId = randomUUID();
    const otherFirmId = randomUUID();
    const actor: Actor = { userId: randomUUID(), firmId, role: "admin" };
    const secondAdmin: Actor = { userId: randomUUID(), firmId, role: "admin" };
    const viewer: Actor = { userId: randomUUID(), firmId, role: "viewer" };
    const outsider: Actor = {
      userId: randomUUID(),
      firmId: otherFirmId,
      role: "admin",
    };
    const start = "2026-10-24T00:00:00.000Z";
    const at = (offset: number) =>
      new Date(Date.parse(start) + offset).toISOString();
    let admin: ReturnType<typeof postgres> | undefined;
    let db: ReturnType<typeof postgres>;
    let repository: ReturnType<typeof createCompanyRepository>;
    let isolatedDatabaseUrl: string;
    let companies: ReturnType<typeof createCompanyService>;
    const create = (owner = actor) =>
      companies.createCompany(owner, {
        requestId: randomUUID(),
        name: `TEST ${randomUUID()}`,
        domain: `${randomUUID()}.example.com`,
      });
    const enqueue = (
      companyId: string,
      now = start,
      requestId = randomUUID(),
    ) =>
      repository.jobs.enqueue(
        actor,
        companyId,
        requestId,
        `TEST enqueue ${companyId}`,
        now,
      );
    const claim = async (now = start, leaseMs = 60_000): Promise<JobLease> => {
      const lease = await repository.jobs.claim(now, leaseMs);
      if (!lease) throw new Error("TEST expected due job");
      return lease;
    };
    const complete = async (companyId: string, now = start) => {
      let lease: JobLease | null = null;
      for (let count = 0; count < 4; count++) {
        const workspace = await repository.jobs.workspace(actor, companyId);
        if (workspace.jobs[0]?.state === "succeeded") return workspace;
        lease ??= await claim(now);
        expect(await repository.jobs.commitPage(lease, now, 60_000)).toBe(true);
      }
      throw new Error("TEST fixture did not complete within four pages");
    };
    beforeAll(async () => {
      if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required");
      const url = new URL(databaseUrl);
      if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
        throw new Error("Local test database required");
      admin = postgres(databaseUrl, { onnotice: () => {} });
      await admin`CREATE SCHEMA ${admin(schema)}`;
      url.searchParams.set("options", `-c search_path=${schema}`);
      db = postgres(url.toString(), { onnotice: () => {} });
      const root = new URL("../../../../drizzle/", import.meta.url);
      const journal = JSON.parse(
        await readFile(new URL("meta/_journal.json", root), "utf8"),
      ) as { entries: { tag: string }[] };
      for (const { tag } of journal.entries) {
        const source = await readFile(new URL(`${tag}.sql`, root), "utf8");
        for (const statement of source.split("--> statement-breakpoint"))
          if (statement.trim())
            await db.unsafe(statement.replaceAll('"public".', `"${schema}".`));
      }
      isolatedDatabaseUrl = url.toString();
      repository = createCompanyRepository(isolatedDatabaseUrl);
      companies = createCompanyService({
        repository,
        clock: { id: randomUUID, now: () => start },
      });
    });
    beforeEach(async () => {
      await db`TRUNCATE research_firms CASCADE`;
      await db`INSERT INTO research_firms (id,name,state) VALUES (${firmId},'Jobs test firm','{}'::jsonb), (${otherFirmId},'Other firm','{}'::jsonb)`;
      for (const member of [actor, secondAdmin, viewer, outsider])
        await db`INSERT INTO research_memberships (user_id,firm_id,role) VALUES (${member.userId},${member.firmId},${member.role})`;
    });
    afterAll(async () => {
      await repository?.close();
      await db?.end();
      if (admin)
        try {
          await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
        } finally {
          await admin.end();
        }
    });
    it("runs the real bounded worker CLI and honors the fixture processing flag", async () => {
      const company = await create();
      await enqueue(company.id);
      const run = (fixturesEnabled: boolean) =>
        promisify(execFile)(
          "pnpm",
          ["exec", "tsx", "scripts/company-worker.ts", "--once"],
          {
            cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
            env: {
              ...process.env,
              DATABASE_URL: isolatedDatabaseUrl,
              COMPANY_WORKER_ENABLED: "true",
              COMPANY_FIXTURE_JOBS_ENABLED: String(fixturesEnabled),
              COMPANY_WORKER_BATCH_SIZE: "10",
              COMPANY_WORKER_CONCURRENCY: "1",
            },
            timeout: 20_000,
            maxBuffer: 16_384,
          },
        );
      const disabled = await run(false);
      expect(disabled.stdout).toContain("completed 0 jobs");
      expect(
        (await repository.jobs.workspace(actor, company.id)).jobs[0].state,
      ).toBe("queued");
      const completed = await run(true);
      expect(completed.stdout).toContain("completed 1 jobs");
      expect(completed.stdout).toContain("consumed 1 publications");
      expect(
        (await repository.jobs.workspace(actor, company.id)).jobs[0],
      ).toMatchObject({ state: "succeeded", checkpoint: 2 });
      expect(
        await db`SELECT publication_id FROM intelligence_publication_receipts WHERE firm_id=${firmId}`,
      ).toHaveLength(1);
    }, 30_000);
    it("coalesces concurrent refreshes, replays request keys, and grants only one claim", async () => {
      const company = await create();
      const requestId = randomUUID();
      const queued = await Promise.all([
        enqueue(company.id, start, requestId),
        enqueue(company.id, start, requestId),
        enqueue(company.id),
      ]);
      expect(new Set(queued.map((job) => job.id)).size).toBe(1);
      const claims = await Promise.all([
        repository.jobs.claim(start, 60_000),
        repository.jobs.claim(start, 60_000),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(
        (await repository.jobs.workspace(secondAdmin, company.id)).jobs,
      ).toHaveLength(1);
      await expect(
        repository.jobs.enqueue(
          actor,
          company.id,
          requestId,
          "different",
          start,
        ),
      ).rejects.toMatchObject({ code: "conflict" });
    });
    it("fences stale tokens after expiry and reclaim without accepting commit, renew, or failure", async () => {
      const company = await create();
      await enqueue(company.id);
      const old = await claim(start, 1_000);
      expect(await repository.jobs.commitPage(old, at(1_000), 1_000)).toBe(
        false,
      );
      expect(await repository.jobs.renew(old, at(1_000), 1_000)).toBe(false);
      const replacement = await claim(at(1_001), 60_000);
      expect(replacement.token).not.toBe(old.token);
      expect(replacement.job.attempts).toBe(2);
      expect(await repository.jobs.commitPage(old, at(1_002), 60_000)).toBe(
        false,
      );
      expect(
        await repository.jobs.fail(old, at(1_002), "transient", true),
      ).toBe(false);
      expect(await repository.jobs.renew(old, at(1_002), 60_000)).toBe(false);
      expect(
        await repository.jobs.commitPage(replacement, at(1_002), 60_000),
      ).toBe(true);
    });
    it("commits fixture pages with checkpoints and deduplicates repeated refreshes", async () => {
      const company = await create();
      await enqueue(company.id);
      const first = await claim();
      expect(await repository.jobs.commitPage(first, start, 60_000)).toBe(true);
      const partial = await repository.jobs.workspace(actor, company.id);
      expect(partial.jobs[0].checkpoint).toBe(1);
      // A process may disappear after the atomic commit but before acknowledging it.
      const profileBefore = await companies.profile(actor, company.id);
      const signals = createManualSignalsService({
        repository: repository.signals,
        clock: { id: randomUUID, now: () => start },
      });
      const signalsBefore = await signals.workspace(actor, company.id);
      await complete(company.id, at(60_001));
      const finalProfile = await companies.profile(actor, company.id);
      const finalSignals = await signals.workspace(actor, company.id);
      expect(finalProfile.assertions.length).toBeGreaterThanOrEqual(
        profileBefore.assertions.length,
      );
      expect(finalSignals.signals.length).toBeGreaterThanOrEqual(
        signalsBefore.signals.length,
      );
      const firstPublications = (
        await repository.jobs.workspace(actor, company.id)
      ).publications;
      expect(firstPublications.length).toBeGreaterThan(0);
      await enqueue(company.id, at(60_002));
      const repeated = await complete(company.id, at(60_002));
      expect(
        (await companies.profile(actor, company.id)).assertions,
      ).toHaveLength(finalProfile.assertions.length);
      expect((await signals.workspace(actor, company.id)).signals).toHaveLength(
        finalSignals.signals.length,
      );
      expect(repeated.publications).toHaveLength(firstPublications.length);
      expect(
        repeated.capabilities.filter(
          (capability) => capability.state === "succeeded",
        ).length,
      ).toBeGreaterThanOrEqual(2);
    });
    it("bounds retries at six attempts and requires an audited, versioned admin replay", async () => {
      const company = await create();
      const job = await enqueue(company.id);
      for (let attempt = 1; attempt <= 6; attempt++) {
        const lease = await claim(at(attempt * 120_000));
        expect(lease.job.attempts).toBe(attempt);
        expect(
          await repository.jobs.fail(
            lease,
            at(attempt * 120_000),
            "transient",
            true,
          ),
        ).toBe(true);
      }
      expect(
        await repository.jobs.claim(at(24 * 60 * 60_000), 60_000),
      ).toBeNull();
      const failed = (await repository.jobs.workspace(actor, company.id))
        .jobs[0];
      expect(failed.state).toBe("failed");
      expect(failed.attempts).toBe(6);
      await expect(
        repository.jobs.replay(
          viewer,
          company.id,
          job.id,
          failed.version,
          "TEST replay",
          randomUUID(),
          "viewer",
          at(24 * 60 * 60_000),
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        repository.jobs.replay(
          actor,
          company.id,
          job.id,
          failed.version - 1,
          "TEST replay",
          randomUUID(),
          "stale",
          at(24 * 60 * 60_000),
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      const requestId = randomUUID();
      const replay = await repository.jobs.replay(
        actor,
        company.id,
        job.id,
        failed.version,
        "TEST retry after recovery",
        requestId,
        "replay",
        at(24 * 60 * 60_000),
      );
      expect(replay).toMatchObject({
        state: "queued",
        attempts: 0,
        checkpoint: 0,
        runStartedAt: null,
      });
      expect(
        await repository.jobs.replay(
          actor,
          company.id,
          job.id,
          failed.version,
          "TEST retry after recovery",
          requestId,
          "replay",
          at(24 * 60 * 60_000),
        ),
      ).toEqual(replay);
      const audits =
        await db`SELECT detail FROM intelligence_audit WHERE firm_id=${firmId} AND detail::text LIKE '%TEST retry after recovery%'`;
      expect(audits).toHaveLength(1);
    });
    it("retains committed capability progress when failed work is replayed", async () => {
      const company = await create();
      await enqueue(company.id);
      const lease = await claim();
      expect(await repository.jobs.commitPage(lease, start, 60_000)).toBe(true);
      expect(
        await repository.jobs.fail(lease, at(1), "invalid_fixture", false),
      ).toBe(true);
      const failed = (await repository.jobs.workspace(actor, company.id))
        .jobs[0];
      expect(failed).toMatchObject({ checkpoint: 1, state: "failed" });
      const replay = await repository.jobs.replay(
        actor,
        company.id,
        failed.id,
        failed.version,
        "TEST fixture configuration repaired",
        randomUUID(),
        "partial replay",
        at(2),
      );
      expect(replay.checkpoint).toBe(1);
      await complete(company.id, at(2));
      const profile = await companies.profile(actor, company.id);
      expect(profile.assertions).toHaveLength(1);
      const workspace = await repository.jobs.workspace(actor, company.id);
      expect(workspace.publications).toHaveLength(1);
      expect(
        workspace.capabilities.every(
          (capability) => capability.state === "succeeded",
        ),
      ).toBe(true);
      expect(
        await db`SELECT page FROM intelligence_ingestion_outcomes WHERE company_id=${company.id}`,
      ).toHaveLength(2);
    });
    it("rolls back a fixture page if its ingestion outcome cannot commit", async () => {
      const company = await create();
      await enqueue(company.id);
      const lease = await claim();
      await db.unsafe(
        "CREATE FUNCTION test_reject_outcome() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'TEST outcome failure'; END $$",
      );
      await db.unsafe(
        "CREATE TRIGGER test_reject_outcome BEFORE INSERT ON intelligence_ingestion_outcomes FOR EACH ROW EXECUTE FUNCTION test_reject_outcome()",
      );
      try {
        await expect(
          repository.jobs.commitPage(lease, start, 60_000),
        ).rejects.toThrow();
        expect(
          (await companies.profile(actor, company.id)).assertions,
        ).toHaveLength(0);
        expect(
          (await repository.jobs.workspace(actor, company.id)).jobs[0]
            .checkpoint,
        ).toBe(0);
      } finally {
        await db.unsafe(
          "DROP TRIGGER test_reject_outcome ON intelligence_ingestion_outcomes",
        );
        await db.unsafe("DROP FUNCTION test_reject_outcome()");
      }
      expect(await repository.jobs.commitPage(lease, start, 60_000)).toBe(true);
      expect(
        (await companies.profile(actor, company.id)).assertions,
      ).toHaveLength(1);
    });
    it("fails an abandoned run outside its 24 hour retry window", async () => {
      const company = await create();
      await enqueue(company.id);
      await claim(start, 1_000);
      expect(
        await repository.jobs.claim(at(24 * 60 * 60_000 + 1), 60_000),
      ).toBeNull();
      expect(
        (await repository.jobs.workspace(actor, company.id)).jobs[0],
      ).toMatchObject({ state: "failed", attempts: 1 });
    });
    it("rechecks membership for queue, status and leased page commits", async () => {
      const company = await create();
      const otherCompany = await create(outsider);
      await expect(
        repository.jobs.enqueue(
          viewer,
          company.id,
          randomUUID(),
          "viewer",
          start,
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        repository.jobs.workspace(outsider, company.id),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(enqueue(otherCompany.id)).rejects.toMatchObject({
        code: "not_found",
      });
      await enqueue(company.id);
      const lease = await claim();
      await db`DELETE FROM research_memberships WHERE user_id=${actor.userId} AND firm_id=${firmId}`;
      await expect(
        repository.jobs.workspace(actor, company.id),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(await repository.jobs.commitPage(lease, start, 60_000)).toBe(
        false,
      );
      expect(
        (await repository.jobs.workspace(secondAdmin, company.id)).jobs[0]
          .state,
      ).toBe("cancelled");
      expect(
        (await companies.profile(viewer, company.id)).assertions,
      ).toHaveLength(0);
      expect(
        (await repository.jobs.workspace(secondAdmin, company.id)).publications,
      ).toHaveLength(0);
    });
    it("keeps signal mutations and publication clocks atomic, ordered, and replay safe", async () => {
      const company = await create();
      let timestamp = start;
      const signals = createManualSignalsService({
        repository: repository.signals,
        clock: { id: randomUUID, now: () => timestamp },
      });
      const input = {
        requestId: randomUUID(),
        expectedCompanyVersion: 1,
        payload: {
          category: "product",
          title: "TEST launch",
          summary: "TEST published evidence",
          eventDate: { precision: "unknown", value: null },
          sources: [
            {
              url: "https://example.com/launch",
              title: "TEST source",
              publishedOn: null,
              observedAt: start,
            },
          ],
          financing: null,
          status: "unreviewed",
        },
      };
      const result = await signals.createSignal(actor, company.id, input);
      await signals.createSignal(actor, company.id, input);
      let published = (await repository.jobs.workspace(actor, company.id))
        .publications;
      expect(published).toHaveLength(1);
      expect(published[0]).toMatchObject({
        firmId,
        companyId: company.id,
        type: "signal.created",
        signalId: result.signals[0].signal.id,
        schemaVersion: 1,
      });
      timestamp = at(-1_000);
      const correction = {
        requestId: randomUUID(),
        expectedCompanyVersion: result.companyVersion,
        expectedSignalVersion: 1,
        reason: "TEST rollback clock",
        payload: {
          ...input.payload,
          title: "TEST corrected launch",
          sources: [{ ...input.payload.sources[0], observedAt: timestamp }],
        },
      };
      await signals.correctSignal(
        actor,
        company.id,
        result.signals[0].signal.id,
        correction,
      );
      published = (await repository.jobs.workspace(actor, company.id))
        .publications;
      expect(published).toHaveLength(2);
      expect(new Set(published.map((row) => row.sequence)).size).toBe(2);
      expect(
        published
          .map((row) => BigInt(row.sequence))
          .sort((a, b) => (a < b ? -1 : 1)),
      ).toEqual([BigInt(1), BigInt(2)]);
      expect(await repository.jobs.consumePublications(start, 100)).toBe(2);
      expect(await repository.jobs.consumePublications(start, 100)).toBe(0);
      await db`UPDATE intelligence_publication_checkpoints SET sequence=0 WHERE firm_id=${firmId}`;
      expect(await repository.jobs.consumePublications(start, 100)).toBe(2);
      expect(
        await db`SELECT publication_id FROM intelligence_publication_receipts WHERE firm_id=${firmId}`,
      ).toHaveLength(2);
      expect(await repository.jobs.consumePublications(start, 100)).toBe(0);
    });
    it("rolls back domain changes, request results and publication sequence when outbox append fails", async () => {
      const company = await create();
      const signals = createManualSignalsService({
        repository: repository.signals,
        clock: { id: randomUUID, now: () => start },
      });
      const input = {
        requestId: randomUUID(),
        expectedCompanyVersion: 1,
        payload: {
          category: "product",
          title: "TEST rollback launch",
          summary: "TEST atomic publication",
          eventDate: { precision: "unknown", value: null },
          sources: [
            {
              url: "https://example.com/rollback",
              title: "TEST source",
              publishedOn: null,
              observedAt: start,
            },
          ],
          financing: null,
          status: "unreviewed",
        },
      };
      await db.unsafe(
        "CREATE FUNCTION test_reject_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'TEST outbox failure'; END $$",
      );
      await db.unsafe(
        "CREATE TRIGGER test_reject_publication BEFORE INSERT ON intelligence_outbox FOR EACH ROW EXECUTE FUNCTION test_reject_publication()",
      );
      try {
        await expect(
          signals.createSignal(actor, company.id, input),
        ).rejects.toThrow();
        expect(
          (await signals.workspace(actor, company.id)).signals,
        ).toHaveLength(0);
        expect(
          (await companies.profile(actor, company.id)).company.version,
        ).toBe(1);
        expect(
          (await repository.jobs.workspace(actor, company.id)).publications,
        ).toHaveLength(0);
        expect(
          await db`SELECT request_id FROM intelligence_requests WHERE request_id=${input.requestId}`,
        ).toHaveLength(0);
      } finally {
        await db.unsafe(
          "DROP TRIGGER test_reject_publication ON intelligence_outbox",
        );
        await db.unsafe("DROP FUNCTION test_reject_publication()");
      }
      await signals.createSignal(actor, company.id, input);
      expect(
        (await repository.jobs.workspace(actor, company.id)).publications[0]
          .sequence,
      ).toBe("1");
    });
    it("serializes publication sequences for concurrent company writes within one firm", async () => {
      const first = await create();
      const second = await create();
      const signals = createManualSignalsService({
        repository: repository.signals,
        clock: { id: randomUUID, now: () => start },
      });
      await Promise.all(
        [first, second].map((company) =>
          signals.createSignal(actor, company.id, {
            requestId: randomUUID(),
            expectedCompanyVersion: 1,
            payload: {
              category: "product",
              title: `TEST launch ${company.id}`,
              summary: "TEST concurrent",
              eventDate: { precision: "unknown", value: null },
              sources: [
                {
                  url: "https://example.com/concurrent",
                  title: "TEST source",
                  publishedOn: null,
                  observedAt: start,
                },
              ],
              financing: null,
              status: "unreviewed",
            },
          }),
        ),
      );
      const rows =
        await db`SELECT sequence::text FROM intelligence_outbox WHERE firm_id=${firmId} ORDER BY sequence`;
      expect(rows.map((row) => row.sequence)).toEqual(["1", "2"]);
      expect(await repository.jobs.consumePublications(start, 1)).toBe(1);
      expect(await repository.jobs.consumePublications(start, 1)).toBe(1);
      expect(await repository.jobs.consumePublications(start, 1)).toBe(0);
    });
    it("publishes metadata-only envelopes for source corrections, reassociation and merge", async () => {
      const source = await create();
      const target = await create();
      const survivor = await create();
      const clock = { id: randomUUID, now: () => start };
      const signals = createManualSignalsService({
        repository: repository.signals,
        clock,
      });
      const reviews = createSignalReviewsService({
        repository: repository.reviews,
        clock,
      });
      const payload = {
        category: "product",
        title: "TEST private source title",
        summary: "TEST private evidence content",
        eventDate: { precision: "unknown", value: null },
        sources: [
          {
            url: "https://example.com/private-evidence",
            title: "TEST private document",
            publishedOn: null,
            observedAt: start,
          },
        ],
        financing: null,
        status: "unreviewed",
      };
      const created = await signals.createSignal(actor, source.id, {
        requestId: randomUUID(),
        expectedCompanyVersion: 1,
        payload,
      });
      const signalId = created.signals[0].signal.id;
      const corrected = await signals.correctSignal(
        actor,
        source.id,
        signalId,
        {
          requestId: randomUUID(),
          expectedCompanyVersion: created.companyVersion,
          expectedSignalVersion: 1,
          reason: "TEST additional source",
          payload: {
            ...payload,
            sources: [
              { ...payload.sources[0], title: "TEST renamed document" },
            ],
          },
        },
      );
      await reviews.reassociate(actor, source.id, signalId, {
        requestId: randomUUID(),
        targetCompanyId: target.id,
        expectedCompanyVersion: corrected.companyVersion,
        expectedTargetCompanyVersion: target.version,
        expectedSignalVersion: 2,
        reason: "TEST corrected association",
      });
      const merges = createCompanyMergesService({
        repository: repository.merges,
        clock,
      });
      const preview = await merges.preview(actor, {
        sourceCompanyId: target.id,
        survivorCompanyId: survivor.id,
      });
      const merged = await merges.merge(actor, {
        requestId: randomUUID(),
        sourceCompanyId: target.id,
        survivorCompanyId: survivor.id,
        expectedSourceVersion: preview.source.version,
        expectedSurvivorVersion: preview.survivor.version,
        digest: preview.digest,
        reason: "TEST canonical company",
        decisions: [],
      });
      const events =
        await db`SELECT * FROM intelligence_outbox WHERE firm_id=${firmId} ORDER BY sequence`;
      expect(events.map((row) => row.type)).toEqual([
        "signal.created",
        "signal.corrected",
        "signal.reassociated",
        "signal.reassociated",
        "company.merged",
      ]);
      expect(events[1]).toMatchObject({
        material: false,
        signal_id: signalId,
        company_id: source.id,
      });
      expect(events[2]).toMatchObject({
        previous_company_id: source.id,
        company_id: target.id,
        signal_id: signalId,
        material: true,
      });
      expect(events[3]).toMatchObject({
        previous_company_id: target.id,
        company_id: survivor.id,
        signal_id: signalId,
      });
      expect(events[4]).toMatchObject({
        previous_company_id: target.id,
        company_id: survivor.id,
        merge_id: merged.mergeId,
        signal_id: null,
        revision_id: null,
      });
      for (const event of events) {
        expect(event.schema_version).toBe(1);
        expect(event.policy_version).toBeTruthy();
        expect(event.correlation_id).toBeTruthy();
        expect(Object.keys(event).sort()).toEqual(
          [
            "id",
            "firm_id",
            "sequence",
            "schema_version",
            "type",
            "company_id",
            "signal_id",
            "revision_id",
            "previous_company_id",
            "merge_id",
            "material",
            "policy_version",
            "correlation_id",
            "created_at",
          ].sort(),
        );
      }
      expect(JSON.stringify(events)).not.toContain("private evidence");
      expect(JSON.stringify(events)).not.toContain("https://");
    });
    it("enforces outbox firm associations, receipt sequence context and complete leases in PostgreSQL", async () => {
      const company = await create();
      const otherCompany = await create(outsider);
      const otherTarget = await create(outsider);
      const clock = { id: randomUUID, now: () => start };
      const signals = createManualSignalsService({
        repository: repository.signals,
        clock,
      });
      const payload = {
        category: "product",
        title: "TEST constraints",
        summary: "TEST valid reference",
        eventDate: { precision: "unknown", value: null },
        sources: [
          {
            url: "https://example.com/constraints",
            title: "TEST source",
            publishedOn: null,
            observedAt: start,
          },
        ],
        financing: null,
        status: "unreviewed",
      };
      await signals.createSignal(actor, company.id, {
        requestId: randomUUID(),
        expectedCompanyVersion: 1,
        payload,
      });
      const otherSignal = await signals.createSignal(
        outsider,
        otherCompany.id,
        { requestId: randomUUID(), expectedCompanyVersion: 1, payload },
      );
      const merges = createCompanyMergesService({
        repository: repository.merges,
        clock,
      });
      const preview = await merges.preview(outsider, {
        sourceCompanyId: otherCompany.id,
        survivorCompanyId: otherTarget.id,
      });
      const otherMerge = await merges.merge(outsider, {
        requestId: randomUUID(),
        sourceCompanyId: otherCompany.id,
        survivorCompanyId: otherTarget.id,
        expectedSourceVersion: preview.source.version,
        expectedSurvivorVersion: preview.survivor.version,
        digest: preview.digest,
        reason: "TEST other firm merger",
        decisions: [],
      });
      const [original] =
        await db`SELECT * FROM intelligence_outbox WHERE firm_id=${firmId}`;
      const deny = async (changes: Record<string, unknown>) => {
        await expect(
          db.begin(async (tx) => {
            await tx`DELETE FROM intelligence_outbox WHERE id=${original.id}`;
            await tx`INSERT INTO intelligence_outbox ${tx({ ...original, id: randomUUID(), ...changes })}`;
          }),
        ).rejects.toMatchObject({ code: "23503" });
      };
      await deny({ revision_id: otherSignal.signals[0].revisions[0].id });
      await deny({
        type: "signal.reassociated",
        previous_company_id: otherTarget.id,
      });
      await deny({
        type: "company.merged",
        signal_id: null,
        revision_id: null,
        previous_company_id: company.id,
        merge_id: otherMerge.mergeId,
      });
      await expect(
        db`INSERT INTO intelligence_publication_receipts (firm_id,consumer,publication_id,sequence,received_at) VALUES (${otherFirmId},'TEST',${original.id},${original.sequence},${start})`,
      ).rejects.toMatchObject({ code: "23503" });
      await expect(
        db`INSERT INTO intelligence_publication_receipts (firm_id,consumer,publication_id,sequence,received_at) VALUES (${firmId},'TEST',${original.id},999,${start})`,
      ).rejects.toMatchObject({ code: "23503" });
      const job = await enqueue(company.id);
      await expect(
        db`UPDATE intelligence_jobs SET lease_token=${randomUUID()},lease_until=null WHERE id=${job.id}`,
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        db`UPDATE intelligence_jobs SET lease_token=null,lease_until=${start} WHERE id=${job.id}`,
      ).rejects.toMatchObject({ code: "23514" });
      expect(
        (await repository.jobs.workspace(actor, company.id)).jobs[0].state,
      ).toBe("queued");
    });
    it("cancels a source lease during merge and deduplicates its committed outcomes at the survivor", async () => {
      const source = await create();
      const survivor = await create();
      await enqueue(source.id);
      const lease = await claim();
      expect(await repository.jobs.commitPage(lease, start, 1_000)).toBe(true);
      const active = await claim(at(1_001));
      const merges = createCompanyMergesService({
        repository: repository.merges,
        clock: { id: randomUUID, now: () => at(1_002) },
      });
      const preview = await merges.preview(actor, {
        sourceCompanyId: source.id,
        survivorCompanyId: survivor.id,
      });
      await merges.merge(actor, {
        requestId: randomUUID(),
        sourceCompanyId: source.id,
        survivorCompanyId: survivor.id,
        expectedSourceVersion: preview.source.version,
        expectedSurvivorVersion: preview.survivor.version,
        digest: preview.digest,
        reason: "TEST duplicate company with running fixture",
        decisions: [],
      });
      expect(await repository.jobs.commitPage(active, at(1_003), 60_000)).toBe(
        false,
      );
      expect(await repository.jobs.renew(active, at(1_003), 60_000)).toBe(
        false,
      );
      await enqueue(survivor.id, at(1_004));
      await complete(survivor.id, at(1_004));
      const workspace = await repository.jobs.workspace(actor, survivor.id);
      expect(
        workspace.publications.filter((row) => row.type === "company.merged"),
      ).toHaveLength(1);
      const profile = await companies.profile(actor, survivor.id);
      expect(
        new Set(
          profile.assertions.map(
            (row) => `${row.field}:${JSON.stringify(row.value)}`,
          ),
        ).size,
      ).toBe(profile.assertions.length);
    });
  },
);
