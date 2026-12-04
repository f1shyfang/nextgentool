import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { env } from "@repo/env/server";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCompanyService } from "../application/service";
import { createSignalReviewsService } from "../application/signal-reviews";
import { createManualSignalsService } from "../application/signals";
import type { SignalPayload } from "../domain/signal-types";
import type { Actor } from "../domain/types";
import { createCompanyRepository } from "./repository";

const databaseUrl = env.TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)(
  "PostgreSQL signal reviews and reassociation",
  () => {
    const schema = `reviews_test_${randomUUID().replaceAll("-", "")}`;
    const firmId = randomUUID();
    const otherFirmId = randomUUID();
    const actor: Actor = { userId: randomUUID(), firmId, role: "contributor" };
    const viewer: Actor = { userId: randomUUID(), firmId, role: "viewer" };
    const outsider: Actor = {
      userId: randomUUID(),
      firmId: otherFirmId,
      role: "contributor",
    };
    const now = "2026-10-24T00:00:00.000Z";
    let admin: ReturnType<typeof postgres> | undefined;
    let sql: ReturnType<typeof postgres>;
    let repository: ReturnType<typeof createCompanyRepository>;
    let companies: ReturnType<typeof createCompanyService>;
    let service: ReturnType<typeof createManualSignalsService>;
    let reviews: ReturnType<typeof createSignalReviewsService>;
    const payload = (changes: Partial<SignalPayload> = {}): SignalPayload => ({
      title: "TEST Seed financing",
      category: "financing",
      summary: "Company announced a financing round.",
      eventDate: { precision: "day", value: "2026-01-15" },
      status: "unreviewed",
      sources: [
        {
          title: "Original announcement",
          url: "https://example.com/round",
          publishedOn: "2026-01-15",
          observedAt: now,
        },
      ],
      financing: {
        roundType: "seed",
        amount: "12345678901234567890.1234",
        currency: "USD",
        investors: ["TEST Capital"],
        valuation: "99999999999999999999.9999",
        valuationKind: "post_money",
      },
      ...changes,
    });
    const createCompany = (owner = actor) =>
      companies.createCompany(owner, {
        requestId: randomUUID(),
        name: `TEST ${randomUUID()}`,
      });
    const record = (id: string, version = 1, body = payload()) =>
      service.createSignal(actor, id, {
        requestId: randomUUID(),
        expectedCompanyVersion: version,
        payload: body,
      });
    beforeAll(async () => {
      if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required");
      const url = new URL(databaseUrl);
      if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
        throw new Error("Local test database required");
      admin = postgres(databaseUrl, { onnotice: () => {} });
      await admin`CREATE SCHEMA ${admin(schema)}`;
      url.searchParams.set("options", `-c search_path=${schema}`);
      sql = postgres(url.toString(), { onnotice: () => {} });
      repository = createCompanyRepository(url.toString());
      const migrationRoot = new URL("../../../../drizzle/", import.meta.url);
      const journal = JSON.parse(
        await readFile(new URL("meta/_journal.json", migrationRoot), "utf8"),
      ) as { entries: { tag: string }[] };
      for (const { tag } of journal.entries) {
        const source = await readFile(
          new URL(`${tag}.sql`, migrationRoot),
          "utf8",
        );
        for (const statement of source.split("--> statement-breakpoint"))
          if (statement.trim())
            await sql.unsafe(statement.replaceAll('"public".', `"${schema}".`));
      }
      await sql`INSERT INTO research_firms (id,name,state) VALUES (${firmId},'Signal test firm','{}'::jsonb), (${otherFirmId},'Other firm','{}'::jsonb)`;
      for (const member of [actor, viewer, outsider])
        await sql`INSERT INTO research_memberships (user_id,firm_id,role) VALUES (${member.userId},${member.firmId},${member.role})`;
      companies = createCompanyService({
        repository,
        clock: { id: randomUUID, now: () => now },
      });
      reviews = createSignalReviewsService({
        repository: repository.reviews,
        clock: { id: randomUUID, now: () => now },
      });
      service = createManualSignalsService({
        repository: repository.signals,
        clock: { id: randomUUID, now: () => now },
      });
    });
    afterAll(async () => {
      await repository?.close();
      await sql?.end();
      if (admin)
        try {
          await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
        } finally {
          await admin.end();
        }
    });

    const moveInput = (targetCompanyId: string) => ({
      requestId: randomUUID(),
      targetCompanyId,
      expectedCompanyVersion: 2,
      expectedTargetCompanyVersion: 1,
      expectedSignalVersion: 1,
      reason: "TEST Correct company association",
    });
    it("moves the head and financing atomically while retaining immutable source history, reports, transfers and audits", async () => {
      const source = await createCompany();
      const target = await createCompany();
      const initial = await record(source.id);
      const head = initial.signals[0];
      const report = (
        await reviews.report(actor, source.id, head.signal.id, {
          requestId: randomUUID(),
          expectedSignalVersion: 1,
          kind: "incorrect_company",
          reason: "TEST Wrong company",
        })
      ).reports[0];
      const preview = await reviews.preview(actor, source.id, head.signal.id, {
        targetCompanyId: target.id,
      });
      expect(preview).toMatchObject({
        sourceCompany: { id: source.id, version: 2 },
        targetCompany: { id: target.id, version: 1 },
        hasFinancing: true,
        signalVersion: 1,
      });
      const input = moveInput(target.id);
      const [result, replay] = await Promise.all([
        reviews.reassociate(actor, source.id, head.signal.id, input),
        reviews.reassociate(actor, source.id, head.signal.id, input),
      ]);
      expect(replay).toEqual(result);
      expect((await service.workspace(actor, source.id)).signals).toEqual([]);
      expect((await service.financingHistory(actor, source.id)).rounds).toEqual(
        [],
      );
      const destination = await service.workspace(actor, target.id);
      expect(destination.companyVersion).toBe(2);
      expect(destination.signals[0].signal).toMatchObject({
        companyId: target.id,
        version: 2,
      });
      expect(destination.signals[0].revisions).toHaveLength(2);
      expect(destination.signals[0].revisions[0]).toEqual(head.revisions[0]);
      expect(destination.signals[0].revisions[1]).toMatchObject({
        companyId: target.id,
        revision: 2,
        payload: head.revisions[0].payload,
      });
      expect(
        (await service.financingHistory(actor, target.id)).rounds[0],
      ).toMatchObject({
        companyId: target.id,
        revisionId: destination.signals[0].revisions[1].id,
        amount: "12345678901234567890.1234",
      });
      const sourceReview = await reviews.workspace(actor, source.id);
      const targetReview = await reviews.workspace(actor, target.id);
      expect(sourceReview.reports[0]).toEqual(report);
      expect(sourceReview.transfers).toHaveLength(1);
      expect(targetReview.transfers).toEqual(sourceReview.transfers);
      expect(
        await sql`SELECT * FROM intelligence_audit WHERE detail->>'signalId'=${head.signal.id} AND action LIKE 'signal.reassociated.%'`,
      ).toHaveLength(2);
      expect((await companies.profile(actor, source.id)).company.version).toBe(
        3,
      );
      const resolved = await reviews.resolveReport(
        actor,
        source.id,
        report.id,
        {
          requestId: randomUUID(),
          expectedReportVersion: 1,
          status: "resolved",
          reason: "TEST Moved to verified company",
        },
      );
      expect(resolved.reports[0]).toMatchObject({
        status: "resolved",
        version: 2,
        revisionId: head.revisions[0].id,
      });
    });
    it("rejects stale versions, same-company moves, cross-firm access, forged roles and revoked membership", async () => {
      const source = await createCompany();
      const target = await createCompany();
      const other = await createCompany(outsider);
      const initial = await record(source.id);
      const id = initial.signals[0].signal.id;
      const input = moveInput(target.id);
      for (const change of [
        { expectedCompanyVersion: 1 },
        { expectedTargetCompanyVersion: 2 },
        { expectedSignalVersion: 2 },
      ])
        await expect(
          reviews.reassociate(actor, source.id, id, {
            ...input,
            requestId: randomUUID(),
            ...change,
          }),
        ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        reviews.preview(actor, source.id, id, { targetCompanyId: source.id }),
      ).rejects.toMatchObject({ code: "invalid" });
      await expect(
        reviews.preview(actor, source.id, id, { targetCompanyId: other.id }),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        reviews.workspace(outsider, source.id),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        reviews.reassociate(viewer, source.id, id, input),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        reviews.reassociate({ ...actor, role: "admin" }, source.id, id, input),
      ).rejects.toMatchObject({ code: "forbidden" });
      const revoked = {
        userId: randomUUID(),
        firmId,
        role: "contributor" as const,
      };
      await sql`INSERT INTO research_memberships (user_id,firm_id,role) VALUES (${revoked.userId},${firmId},'contributor')`;
      await sql`DELETE FROM research_memberships WHERE user_id=${revoked.userId}`;
      await expect(
        reviews.reassociate(revoked, source.id, id, input),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(
        (await service.workspace(actor, source.id)).signals[0].signal.version,
      ).toBe(1);
      expect((await service.workspace(actor, target.id)).signals).toEqual([]);
      expect(
        (await service.financingHistory(actor, source.id)).rounds,
      ).toHaveLength(1);
      expect((await reviews.workspace(actor, source.id)).transfers).toEqual([]);
    });
    it("rolls back a partial move, projection deletion and revision when a later transaction action fails", async () => {
      const source = await createCompany();
      const target = await createCompany();
      const head = (await record(source.id)).signals[0];
      await expect(
        repository.reviews.write(
          actor,
          randomUUID(),
          "rollback-move",
          async (tx) => {
            await tx.replaceFinancing(source.id, head.signal.id, null);
            await tx.moveSignal(
              source.id,
              { ...head.signal, companyId: target.id, version: 2 },
              target.id,
              1,
            );
            await tx.appendRevision({
              ...head.revisions[0],
              id: randomUUID(),
              companyId: target.id,
              revision: 2,
            });
            await tx.bumpVersion(source.id, 999, now);
          },
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(
        (await service.financingHistory(actor, source.id)).rounds,
      ).toHaveLength(1);
      expect(
        (await service.workspace(actor, source.id)).signals[0].revisions,
      ).toHaveLength(1);
      expect((await service.workspace(actor, target.id)).signals).toEqual([]);
    });
    it("records and resolves reports with membership, revision context and optimistic version checks", async () => {
      const company = await createCompany();
      const other = await createCompany();
      const detail = (await record(company.id)).signals[0];
      const input = {
        requestId: randomUUID(),
        expectedSignalVersion: 1,
        kind: "unreliable",
        reason: "TEST Unverified source",
      };
      const first = await reviews.report(
        actor,
        company.id,
        detail.signal.id,
        input,
      );
      expect(
        await reviews.report(actor, company.id, detail.signal.id, input),
      ).toEqual(first);
      await expect(
        reviews.report(actor, company.id, detail.signal.id, {
          ...input,
          reason: "Changed reason",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        reviews.report(viewer, company.id, detail.signal.id, {
          ...input,
          requestId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const report = first.reports[0];
      await expect(
        reviews.resolveReport(actor, company.id, report.id, {
          requestId: randomUUID(),
          expectedReportVersion: 1,
          status: "resolved",
          reason: "TEST Cannot resolve untouched signal",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        reviews.resolveReport(actor, other.id, report.id, {
          requestId: randomUUID(),
          expectedReportVersion: 1,
          status: "dismissed",
          reason: "TEST Wrong company",
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      const result = await reviews.resolveReport(actor, company.id, report.id, {
        requestId: randomUUID(),
        expectedReportVersion: 1,
        status: "dismissed",
        reason: "TEST Source independently verified",
      });
      expect(result.reports[0]).toMatchObject({
        status: "dismissed",
        resolvedBy: actor.userId,
        resolutionReason: "TEST Source independently verified",
      });
      await expect(
        reviews.resolveReport(actor, company.id, report.id, {
          requestId: randomUUID(),
          expectedReportVersion: 1,
          status: "dismissed",
          reason: "TEST Stale",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        sql`INSERT INTO intelligence_signal_reports (id,firm_id,company_id,signal_id,revision_id,title,kind,reason,status,version,created_by,created_at) VALUES (${randomUUID()},${firmId},${other.id},${detail.signal.id},${detail.revisions[0].id},'TEST Signal','duplicate','TEST Wrong context','open',1,${actor.userId},${now})`,
      ).rejects.toMatchObject({ code: "23503" });
    });
    it("keeps global revision numbers through repeated transfers and subsequent corrections", async () => {
      const source = await createCompany();
      const target = await createCompany();
      const original = (await record(source.id)).signals[0];
      await reviews.reassociate(
        actor,
        source.id,
        original.signal.id,
        moveInput(target.id),
      );
      const current = (await service.workspace(actor, target.id)).signals[0];
      await service.correctSignal(actor, target.id, current.signal.id, {
        requestId: randomUUID(),
        expectedCompanyVersion: 2,
        expectedSignalVersion: 2,
        payload: {
          ...current.revisions[1].payload,
          title: "TEST Corrected after reassociation",
        },
        reason: "TEST Correct title",
      });
      await reviews.reassociate(actor, target.id, current.signal.id, {
        requestId: randomUUID(),
        targetCompanyId: source.id,
        expectedCompanyVersion: 3,
        expectedTargetCompanyVersion: 3,
        expectedSignalVersion: 3,
        reason: "TEST Restore original association after review",
      });
      const restored = (await service.workspace(actor, source.id)).signals[0];
      expect(restored.revisions.map((revision) => revision.revision)).toEqual([
        1, 2, 3, 4,
      ]);
      expect(restored.revisions.map((revision) => revision.companyId)).toEqual([
        source.id,
        target.id,
        target.id,
        source.id,
      ]);
      expect(restored.revisions[0]).toEqual(original.revisions[0]);
      expect(
        (await reviews.workspace(actor, source.id)).transfers,
      ).toHaveLength(2);
      expect((await service.financingHistory(actor, target.id)).rounds).toEqual(
        [],
      );
      expect(
        (await service.financingHistory(actor, source.id)).rounds[0].revisionId,
      ).toBe(restored.revisions[3].id);
    });
    it("checks destination duplicates again at commit and audits an explicit distinct-event reason", async () => {
      const source = await createCompany();
      const target = await createCompany();
      const signal = (await record(source.id)).signals[0];
      await record(target.id);
      const preview = await reviews.preview(
        actor,
        source.id,
        signal.signal.id,
        {
          targetCompanyId: target.id,
        },
      );
      expect(preview.duplicateSignalId).not.toBeNull();
      const input = {
        ...moveInput(target.id),
        expectedTargetCompanyVersion: 2,
      };
      await expect(
        reviews.reassociate(actor, source.id, signal.signal.id, input),
      ).rejects.toMatchObject({ code: "conflict" });
      await reviews.reassociate(actor, source.id, signal.signal.id, {
        ...input,
        requestId: randomUUID(),
        duplicateReason: "TEST Independent same-day seed announcement",
      });
      expect((await service.workspace(actor, target.id)).signals).toHaveLength(
        2,
      );
      const [audit] =
        await sql`SELECT detail FROM intelligence_audit WHERE company_id=${source.id} AND action='signal.reassociated.out'`;
      expect(audit.detail.duplicateReason).toBe(
        "TEST Independent same-day seed announcement",
      );
    });
  },
);
