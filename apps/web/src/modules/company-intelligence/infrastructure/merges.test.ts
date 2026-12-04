import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { env } from "@repo/env/server";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCompanyMergesService } from "../application/merges";
import { createCompanyService } from "../application/service";
import { createSignalReviewsService } from "../application/signal-reviews";
import { createManualSignalsService } from "../application/signals";
import type {
  MergeManifest,
  MergeState,
  MergeTransaction,
} from "../domain/merge-types";
import type { FinancingRow, SignalDetail } from "../domain/signal-types";
import type {
  Actor,
  Assertion,
  Company,
  CompanyTransaction,
  Override,
} from "../domain/types";
import { createCompanyRepository } from "./repository";

const databaseUrl = env.TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)("PostgreSQL company merges", () => {
  const schema = `merges_test_${randomUUID().replaceAll("-", "")}`;
  const firmId = randomUUID();
  const otherFirmId = randomUUID();
  const actor: Actor = { userId: randomUUID(), firmId, role: "admin" };
  const viewer: Actor = { userId: randomUUID(), firmId, role: "viewer" };
  const outsider: Actor = {
    userId: randomUUID(),
    firmId: otherFirmId,
    role: "admin",
  };
  const now = "2026-10-24T00:00:00.000Z";
  let admin: ReturnType<typeof postgres> | undefined;
  let db: ReturnType<typeof postgres>;
  let repository: ReturnType<typeof createCompanyRepository>;
  let companies: ReturnType<typeof createCompanyService>;
  const create = (name = `TEST ${randomUUID()}`, owner = actor) =>
    companies.createCompany(owner, {
      requestId: randomUUID(),
      name,
      domain: `${randomUUID()}.example.com`,
    });
  const write = <T>(
    operation: (tx: MergeTransaction) => Promise<T>,
    requestId = randomUUID(),
    fingerprint: string = randomUUID(),
  ) => repository.merges.write(actor, requestId, fingerprint, operation);
  const seed = <T>(operation: (tx: CompanyTransaction) => Promise<T>) =>
    repository.write(actor, randomUUID(), randomUUID(), operation);
  const manifest = (source: Company, survivor: Company): MergeManifest => ({
    id: randomUUID(),
    firmId,
    sourceCompanyId: source.id,
    survivorCompanyId: survivor.id,
    actorId: actor.userId,
    reason: "TEST confirmed same legal company",
    digest: "test-digest",
    decisions: [],
    duplicateReason: null,
    before: { source, survivor },
    after: {},
    createdAt: now,
  });
  const retire = async (
    tx: MergeTransaction,
    source: Company,
    survivor: Company,
  ) => {
    const merge = manifest(source, survivor);
    await tx.insertMerge(merge);
    await tx.retireCompany(source.id, survivor.id, merge.id, now);
    return merge.id;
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
    repository = createCompanyRepository(url.toString());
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
    await db`INSERT INTO research_firms (id,name,state) VALUES (${firmId},'Merge test firm','{}'::jsonb), (${otherFirmId},'Other firm','{}'::jsonb)`;
    for (const member of [actor, viewer, outsider])
      await db`INSERT INTO research_memberships (user_id,firm_id,role) VALUES (${member.userId},${member.firmId},${member.role})`;
    companies = createCompanyService({
      repository,
      clock: { id: randomUUID, now: () => now },
    });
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
  it("resolves redirect chains and aliases before directory limits and hides retired records", async () => {
    const source = await create(`TEST alias ${randomUUID()}`);
    const middle = await create();
    const survivor = await create();
    await write((tx) => retire(tx, source, middle));
    await write((tx) => retire(tx, middle, survivor));
    expect((await companies.profile(viewer, source.id)).company.id).toBe(
      survivor.id,
    );
    const found = await repository.read(viewer, (tx) =>
      tx.listCompanies({ q: source.name, after: null, limit: 1 }),
    );
    expect(found.map((row) => row.id)).toEqual([survivor.id]);
    expect(
      (
        await repository.read(viewer, (tx) =>
          tx.candidates(source.name, source.domain),
        )
      ).map((row) => row.id),
    ).toEqual([survivor.id]);
    const directory = await repository.read(viewer, (tx) =>
      tx.listCompanies({ q: "", after: null, limit: 100 }),
    );
    expect(directory.map((row) => row.id)).not.toContain(source.id);
    expect(directory.map((row) => row.id)).not.toContain(middle.id);
    await expect(write((tx) => tx.getCompany(source.id))).rejects.toMatchObject(
      { code: "conflict" },
    );
    await expect(
      repository.read(outsider, (tx) => tx.getCompany(source.id)),
    ).resolves.toBeNull();
  });
  it("preserves fact and override identity, releasing losing pins before assertion cascade", async () => {
    const source = await create();
    const survivor = await create();
    const fact = (companyId: string, value: string): Assertion => ({
      id: randomUUID(),
      firmId,
      companyId,
      field: "sector",
      value,
      sourceUrl: "https://example.com",
      sourceTitle: "TEST source",
      observedAt: now,
      claimKind: "manual",
      reviewStatus: "verified",
      superseded: false,
      createdBy: actor.userId,
      createdAt: now,
    });
    const left = fact(source.id, "Software");
    const right = fact(survivor.id, "Climate");
    const pin = (assertion: Assertion): Override => ({
      id: randomUUID(),
      firmId,
      companyId: assertion.companyId,
      field: assertion.field,
      assertionId: assertion.id,
      active: true,
      reason: "TEST pin",
      createdBy: actor.userId,
      createdAt: now,
    });
    const leftPin = pin(left);
    const rightPin = pin(right);
    await seed(async (tx) => {
      await tx.insertAssertion(left);
      await tx.insertAssertion(right);
      await tx.insertOverride(leftPin);
      await tx.insertOverride(rightPin);
      return true;
    });
    await write(async (tx) => {
      await tx.mergeFacts(source.id, survivor.id, [
        { field: "sector", overrideId: leftPin.id },
      ]);
      return retire(tx, source, survivor);
    });
    const profile = await companies.profile(viewer, source.id);
    expect(profile.assertions.map((row) => row.id).sort()).toEqual(
      [left.id, right.id].sort(),
    );
    expect(
      profile.overrides.find((row) => row.id === leftPin.id),
    ).toMatchObject({ active: true, companyId: survivor.id });
    expect(
      profile.overrides.find((row) => row.id === rightPin.id),
    ).toMatchObject({ active: false });
    expect(profile.fields.sector.value).toBe("Software");
    await expect(
      seed((tx) => tx.insertAssertion(fact(source.id, "stale"))),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("rolls back a partial merge and replays committed requests without rerunning changes", async () => {
    const source = await create();
    const survivor = await create();
    await expect(
      write(async (tx) => {
        await retire(tx, source, survivor);
        throw new Error("TEST rollback");
      }),
    ).rejects.toThrow("TEST rollback");
    expect((await companies.profile(viewer, source.id)).company.id).toBe(
      source.id,
    );
    const requestId = randomUUID();
    const fingerprint = randomUUID();
    const result = await write(
      (tx) => retire(tx, source, survivor),
      requestId,
      fingerprint,
    );
    expect(
      await write(
        async () => {
          throw new Error("must not rerun");
        },
        requestId,
        fingerprint,
      ),
    ).toBe(result);
    await expect(
      write(async () => null, requestId, "different"),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      write((tx) => retire(tx, source, survivor)),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("serializes opposing merges and prevents cycles and cross-firm associations", async () => {
    const first = await create();
    const second = await create();
    const results = await Promise.allSettled([
      write((tx) => retire(tx, first, second)),
      write((tx) => retire(tx, second, first)),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    const other = await create(undefined, outsider);
    const local = await create();
    await expect(write((tx) => retire(tx, local, other))).rejects.toThrow();
    await expect(
      repository.merges.write(viewer, randomUUID(), "viewer", (tx) =>
        retire(tx, local, first),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
  it("moves financing transactionally while retaining report, revision, transfer and audit history at canonical reads", async () => {
    const source = await create();
    const survivor = await create();
    const clock = { id: randomUUID, now: () => now };
    const signals = createManualSignalsService({
      repository: repository.signals,
      clock,
    });
    const reviews = createSignalReviewsService({
      repository: repository.reviews,
      clock,
    });
    const merges = createCompanyMergesService({
      repository: repository.merges,
      clock,
    });
    const workspace = await signals.createSignal(actor, source.id, {
      requestId: randomUUID(),
      expectedCompanyVersion: 1,
      payload: {
        category: "financing",
        title: "TEST seed round",
        summary: "TEST funded",
        eventDate: { precision: "year", value: "2026" },
        sources: [
          {
            url: "https://example.com/round",
            title: "TEST source",
            publishedOn: null,
            observedAt: now,
          },
        ],
        financing: {
          roundType: "seed",
          amount: "12345678901234567890.1234",
          currency: "USD",
          investors: ["TEST Capital"],
          valuation: null,
          valuationKind: null,
        },
        status: "verified",
      },
    });
    const detail = workspace.signals[0];
    const reported = await reviews.report(actor, source.id, detail.signal.id, {
      requestId: randomUUID(),
      expectedSignalVersion: 1,
      kind: "incorrect_company",
      reason: "TEST reported before merge",
    });
    const preview = await merges.preview(actor, {
      sourceCompanyId: source.id,
      survivorCompanyId: survivor.id,
    });
    const result = await merges.merge(actor, {
      requestId: randomUUID(),
      sourceCompanyId: source.id,
      survivorCompanyId: survivor.id,
      expectedSourceVersion: preview.source.version,
      expectedSurvivorVersion: preview.survivor.version,
      digest: preview.digest,
      reason: "TEST duplicate company",
      decisions: [],
    });
    expect(result.survivorCompanyId).toBe(survivor.id);
    const canonical = await signals.workspace(viewer, source.id);
    expect(canonical.signals).toHaveLength(1);
    expect(canonical.signals[0].signal.companyId).toBe(survivor.id);
    expect(canonical.signals[0].revisions.map((row) => row.companyId)).toEqual([
      source.id,
      survivor.id,
    ]);
    expect(
      (await signals.financingHistory(viewer, source.id)).rounds[0],
    ).toMatchObject({
      companyId: survivor.id,
      amount: "12345678901234567890.1234",
    });
    expect(
      await db`SELECT * FROM intelligence_financing WHERE company_id=${source.id}`,
    ).toHaveLength(0);
    const queue = await reviews.workspace(viewer, survivor.id);
    expect(queue.reports[0].id).toBe(reported.reports[0].id);
    expect(queue.reports[0].companyId).toBe(source.id);
    const resolved = await reviews.resolveReport(
      actor,
      survivor.id,
      queue.reports[0].id,
      {
        requestId: randomUUID(),
        expectedReportVersion: 1,
        status: "resolved",
        reason: "TEST company merged",
      },
    );
    expect(resolved.reports[0].status).toBe("resolved");
    expect(queue.transfers).toHaveLength(1);
    const state = await repository.merges.read(viewer, (tx) =>
      tx.mergeState(survivor.id),
    );
    expect(state?.audits.length).toBeGreaterThanOrEqual(5);
    expect(state?.redirects).toHaveLength(1);
    const [saved] =
      await db`SELECT * FROM intelligence_company_merges WHERE id=${result.mergeId}`;
    expect(saved.before.source.state.company.id).toBe(source.id);
    expect(saved.after.signalRevisions[0].previousRevisionId).toBe(
      detail.revisions[0].id,
    );
    await expect(
      signals.correctSignal(actor, source.id, detail.signal.id, {
        requestId: randomUUID(),
        expectedCompanyVersion: workspace.companyVersion,
        expectedSignalVersion: 1,
        payload: detail.revisions[0].payload,
        reason: "TEST stale edit",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("invalidates previews on report-only changes even when company versions are unchanged", async () => {
    const source = await create();
    const survivor = await create();
    const clock = { id: randomUUID, now: () => now };
    const signals = createManualSignalsService({
      repository: repository.signals,
      clock,
    });
    const reviews = createSignalReviewsService({
      repository: repository.reviews,
      clock,
    });
    const merges = createCompanyMergesService({
      repository: repository.merges,
      clock,
    });
    const workspace = await signals.createSignal(actor, source.id, {
      requestId: randomUUID(),
      expectedCompanyVersion: 1,
      payload: {
        category: "product",
        title: "TEST product",
        summary: "TEST release",
        eventDate: { precision: "unknown", value: null },
        sources: [
          {
            url: "https://example.com/release",
            title: "TEST source",
            publishedOn: null,
            observedAt: now,
          },
        ],
        financing: null,
        status: "unreviewed",
      },
    });
    const preview = await merges.preview(actor, {
      sourceCompanyId: source.id,
      survivorCompanyId: survivor.id,
    });
    await reviews.report(actor, source.id, workspace.signals[0].signal.id, {
      requestId: randomUUID(),
      expectedSignalVersion: 1,
      kind: "unreliable",
      reason: "TEST new concern",
    });
    expect((await companies.profile(viewer, source.id)).company.version).toBe(
      preview.source.version,
    );
    await expect(
      merges.merge(actor, {
        requestId: randomUUID(),
        sourceCompanyId: source.id,
        survivorCompanyId: survivor.id,
        expectedSourceVersion: preview.source.version,
        expectedSurvivorVersion: preview.survivor.version,
        digest: preview.digest,
        reason: "TEST old preview",
        decisions: [],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await companies.profile(viewer, source.id)).company.id).toBe(
      source.id,
    );
  });
  it("rolls back all service changes when revision append fails after facts and signal head move", async () => {
    const source = await create();
    const survivor = await create();
    const clock = { id: randomUUID, now: () => now };
    const signals = createManualSignalsService({
      repository: repository.signals,
      clock,
    });
    const workspace = await signals.createSignal(actor, source.id, {
      requestId: randomUUID(),
      expectedCompanyVersion: 1,
      payload: {
        category: "product",
        title: "TEST rollback product",
        summary: "TEST release",
        eventDate: { precision: "unknown", value: null },
        sources: [
          {
            url: "https://example.com/release",
            title: "TEST source",
            publishedOn: null,
            observedAt: now,
          },
        ],
        financing: null,
        status: "unreviewed",
      },
    });
    const assertion: Assertion = {
      id: randomUUID(),
      firmId,
      companyId: source.id,
      field: "sector",
      value: "TEST sector",
      sourceUrl: "https://example.com",
      sourceTitle: "TEST source",
      observedAt: now,
      claimKind: "manual",
      reviewStatus: "verified",
      superseded: false,
      createdBy: actor.userId,
      createdAt: now,
    };
    await seed(async (tx) => {
      await tx.insertAssertion(assertion);
      return true;
    });
    const good = createCompanyMergesService({
      repository: repository.merges,
      clock,
    });
    const broken = createCompanyMergesService({
      repository: {
        read: repository.merges.read,
        write: (owner, requestId, fingerprint, operation) =>
          repository.merges.write(owner, requestId, fingerprint, (tx) =>
            operation({
              ...tx,
              appendRevision: async () => {
                throw new Error("TEST injected revision failure");
              },
            }),
          ),
      },
      clock,
    });
    const preview = await good.preview(actor, {
      sourceCompanyId: source.id,
      survivorCompanyId: survivor.id,
    });
    const input = {
      requestId: randomUUID(),
      sourceCompanyId: source.id,
      survivorCompanyId: survivor.id,
      expectedSourceVersion: preview.source.version,
      expectedSurvivorVersion: preview.survivor.version,
      digest: preview.digest,
      reason: "TEST transactional merge",
      decisions: [],
    };
    await expect(broken.merge(actor, input)).rejects.toThrow(
      "TEST injected revision failure",
    );
    const sourceAfter = await companies.profile(viewer, source.id);
    expect(sourceAfter.company.version).toBe(workspace.companyVersion);
    expect(sourceAfter.assertions[0].companyId).toBe(source.id);
    expect(
      (await signals.workspace(viewer, source.id)).signals[0].signal.companyId,
    ).toBe(source.id);
    expect((await signals.workspace(viewer, survivor.id)).signals).toHaveLength(
      0,
    );
    expect(
      (
        await good.preview(actor, {
          sourceCompanyId: source.id,
          survivorCompanyId: survivor.id,
        })
      ).digest,
    ).toBe(preview.digest);
    // The failed request did not consume its idempotency key and can safely retry.
    await expect(good.merge(actor, input)).resolves.toMatchObject({
      survivorCompanyId: survivor.id,
    });
  });
  it("serializes commits from the same preview with one merge manifest and stable retry response", async () => {
    const source = await create();
    const survivor = await create();
    const merges = createCompanyMergesService({
      repository: repository.merges,
      clock: { id: randomUUID, now: () => now },
    });
    const preview = await merges.preview(actor, {
      sourceCompanyId: source.id,
      survivorCompanyId: survivor.id,
    });
    const input = {
      requestId: randomUUID(),
      sourceCompanyId: source.id,
      survivorCompanyId: survivor.id,
      expectedSourceVersion: preview.source.version,
      expectedSurvivorVersion: preview.survivor.version,
      digest: preview.digest,
      reason: "TEST concurrent merge",
      decisions: [],
    };
    const results = await Promise.all([
      merges.merge(actor, input),
      merges.merge(actor, input),
    ]);
    expect(results[1]).toEqual(results[0]);
    expect(
      await db`SELECT id FROM intelligence_company_merges WHERE source_company_id=${source.id}`,
    ).toHaveLength(1);
    await expect(
      merges.merge(actor, { ...input, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("resolves reports through retired cohorts after independent signal moves and destination merges", async () => {
    const a = await create();
    const b = await create();
    const c = await create();
    const d = await create();
    const e = await create();
    const clock = { id: randomUUID, now: () => now };
    const signals = createManualSignalsService({
      repository: repository.signals,
      clock,
    });
    const reviews = createSignalReviewsService({
      repository: repository.reviews,
      clock,
    });
    const merges = createCompanyMergesService({
      repository: repository.merges,
      clock,
    });
    const original = await signals.createSignal(actor, a.id, {
      requestId: randomUUID(),
      expectedCompanyVersion: 1,
      payload: {
        category: "product",
        title: "TEST report traversal",
        summary: "TEST release",
        eventDate: { precision: "unknown", value: null },
        sources: [
          {
            url: "https://example.com/release",
            title: "TEST source",
            publishedOn: null,
            observedAt: now,
          },
        ],
        financing: null,
        status: "unreviewed",
      },
    });
    const signalId = original.signals[0].signal.id;
    const reported = await reviews.report(actor, a.id, signalId, {
      requestId: randomUUID(),
      expectedSignalVersion: 1,
      kind: "incorrect_company",
      reason: "TEST association concern",
    });
    await reviews.reassociate(actor, a.id, signalId, {
      requestId: randomUUID(),
      targetCompanyId: c.id,
      expectedCompanyVersion: original.companyVersion,
      expectedTargetCompanyVersion: 1,
      expectedSignalVersion: 1,
      reason: "TEST move before merge",
    });
    const merge = async (
      sourceCompanyId: string,
      survivorCompanyId: string,
    ) => {
      const preview = await merges.preview(actor, {
        sourceCompanyId,
        survivorCompanyId,
      });
      return merges.merge(actor, {
        requestId: randomUUID(),
        sourceCompanyId,
        survivorCompanyId,
        expectedSourceVersion: preview.source.version,
        expectedSurvivorVersion: preview.survivor.version,
        digest: preview.digest,
        reason: "TEST duplicate entity",
        decisions: [],
      });
    };
    await merge(a.id, b.id);
    await merge(c.id, d.id);
    const current = await signals.workspace(viewer, d.id);
    await reviews.reassociate(actor, d.id, signalId, {
      requestId: randomUUID(),
      targetCompanyId: e.id,
      expectedCompanyVersion: current.companyVersion,
      expectedTargetCompanyVersion: 1,
      expectedSignalVersion: current.signals[0].signal.version,
      reason: "TEST move after destination merge",
    });
    const resolved = await reviews.resolveReport(
      actor,
      b.id,
      reported.reports[0].id,
      {
        requestId: randomUUID(),
        expectedReportVersion: 1,
        status: "resolved",
        reason: "TEST corrected through historical associations",
      },
    );
    expect(
      resolved.reports.find((row) => row.id === reported.reports[0].id)?.status,
    ).toBe("resolved");
    expect((await signals.workspace(viewer, e.id)).signals[0].signal.id).toBe(
      signalId,
    );
  });
  it("rehearses manifest reconstruction immediately after a synthetic merge, then rolls back all rehearsal changes", async () => {
    const source = await create();
    const survivor = await create();
    const clock = { id: randomUUID, now: () => now };
    const signals = createManualSignalsService({
      repository: repository.signals,
      clock,
    });
    const merges = createCompanyMergesService({
      repository: repository.merges,
      clock,
    });
    const facts = [source, survivor].map(
      (company): Assertion => ({
        id: randomUUID(),
        firmId,
        companyId: company.id,
        field: "sector",
        value:
          company.id === source.id
            ? "TEST source sector"
            : "TEST survivor sector",
        sourceUrl: "https://example.com/recovery",
        sourceTitle: "TEST recovery source",
        observedAt: now,
        claimKind: "manual",
        reviewStatus: "verified",
        superseded: false,
        createdBy: actor.userId,
        createdAt: now,
      }),
    );
    const pins = facts.map(
      (fact): Override => ({
        id: randomUUID(),
        firmId,
        companyId: fact.companyId,
        field: fact.field,
        assertionId: fact.id,
        active: true,
        reason: "TEST recovery pin",
        createdBy: actor.userId,
        createdAt: now,
      }),
    );
    await seed(async (tx) => {
      for (const fact of facts) await tx.insertAssertion(fact);
      for (const pin of pins) await tx.insertOverride(pin);
      return true;
    });
    await signals.createSignal(actor, source.id, {
      requestId: randomUUID(),
      expectedCompanyVersion: 1,
      payload: {
        category: "financing",
        title: "TEST reconstruction seed round",
        summary: "TEST financing for recovery rehearsal",
        eventDate: { precision: "year", value: "2026" },
        sources: [
          {
            url: "https://example.com/recovery",
            title: "TEST source",
            publishedOn: null,
            observedAt: now,
          },
        ],
        financing: {
          roundType: "seed",
          amount: "12345678901234567890.1234",
          currency: "USD",
          investors: ["TEST investor"],
          valuation: null,
          valuationKind: null,
        },
        status: "verified",
      },
    });
    const preview = await merges.preview(actor, {
      sourceCompanyId: source.id,
      survivorCompanyId: survivor.id,
    });
    const committed = await merges.merge(actor, {
      requestId: randomUUID(),
      sourceCompanyId: source.id,
      survivorCompanyId: survivor.id,
      expectedSourceVersion: preview.source.version,
      expectedSurvivorVersion: preview.survivor.version,
      digest: preview.digest,
      reason: "TEST immediate recovery rehearsal",
      decisions: [{ field: "sector", overrideId: pins[0].id }],
    });
    // No intervening writes: this only rehearses reconstruction of current associations
    // and projections from the manifest. It is deliberately not a complete unmerge.
    const [saved] =
      await db`SELECT before FROM intelligence_company_merges WHERE id=${committed.mergeId}`;
    type Snapshot = {
      state: MergeState;
      signals: SignalDetail[];
      financing: FinancingRow[];
    };
    const before = saved.before as { source: Snapshot; survivor: Snapshot };
    const abort = new Error("TEST manifest reconstruction rehearsal rollback");
    await expect(
      db.begin(async (tx) => {
        const ids = [
          before.source.state.company.id,
          before.survivor.state.company.id,
        ];
        // First release pins to avoid the active-field unique constraint while
        // source assertion associations cascade back to their historical company.
        await tx`UPDATE intelligence_overrides SET active=false WHERE firm_id=${firmId} AND company_id IN ${tx(ids)}`;
        for (const snapshot of [before.source, before.survivor]) {
          for (const fact of snapshot.state.assertions)
            await tx`UPDATE intelligence_assertions SET company_id=${fact.companyId} WHERE firm_id=${firmId} AND id=${fact.id}`;
          for (const pin of snapshot.state.overrides)
            await tx`UPDATE intelligence_overrides SET active=${pin.active} WHERE firm_id=${firmId} AND id=${pin.id}`;
        }
        await tx`DELETE FROM intelligence_financing WHERE firm_id=${firmId} AND company_id IN ${tx(ids)}`;
        for (const snapshot of [before.source, before.survivor]) {
          for (const { signal } of snapshot.signals)
            await tx`UPDATE intelligence_signals SET company_id=${signal.companyId},version=${signal.version},duplicate_key=${signal.duplicateKey},updated_at=${signal.updatedAt} WHERE firm_id=${firmId} AND id=${signal.id}`;
          for (const row of snapshot.financing)
            await tx`INSERT INTO intelligence_financing (firm_id,company_id,signal_id,revision_id,title,round_type,amount,currency,investors,valuation,valuation_kind,date_start,date_end,event_date,status,created_at) VALUES (${row.firmId},${row.companyId},${row.signalId},${row.revisionId},${row.title},${row.roundType},${row.amount},${row.currency},${tx.json(row.investors)},${row.valuation},${row.valuationKind},${row.dateStart},${row.dateEnd},${tx.json(row.eventDate)},${row.status},${row.createdAt})`;
        }
        for (const snapshot of [before.source, before.survivor]) {
          const companyId = snapshot.state.company.id;
          const restoredFacts =
            await tx`SELECT id,company_id,value,review_status FROM intelligence_assertions WHERE firm_id=${firmId} AND company_id=${companyId} ORDER BY id`;
          expect(restoredFacts.map((row) => ({ ...row }))).toEqual(
            snapshot.state.assertions
              .map((fact) => ({
                id: fact.id,
                company_id: fact.companyId,
                value: fact.value,
                review_status: fact.reviewStatus,
              }))
              .sort((a, b) => a.id.localeCompare(b.id)),
          );
          const restoredPins =
            await tx`SELECT id,company_id,assertion_id,active FROM intelligence_overrides WHERE firm_id=${firmId} AND company_id=${companyId} ORDER BY id`;
          expect(restoredPins.map((row) => ({ ...row }))).toEqual(
            snapshot.state.overrides
              .map((pin) => ({
                id: pin.id,
                company_id: pin.companyId,
                assertion_id: pin.assertionId,
                active: pin.active,
              }))
              .sort((a, b) => a.id.localeCompare(b.id)),
          );
          const restoredHeads =
            await tx`SELECT id,company_id,version,duplicate_key FROM intelligence_signals WHERE firm_id=${firmId} AND company_id=${companyId} ORDER BY id`;
          expect(restoredHeads.map((row) => ({ ...row }))).toEqual(
            snapshot.signals
              .map(({ signal }) => ({
                id: signal.id,
                company_id: signal.companyId,
                version: signal.version,
                duplicate_key: signal.duplicateKey,
              }))
              .sort((a, b) => a.id.localeCompare(b.id)),
          );
          const restoredFinancing =
            await tx`SELECT signal_id,company_id,revision_id,amount,currency,investors FROM intelligence_financing WHERE firm_id=${firmId} AND company_id=${companyId} ORDER BY signal_id`;
          expect(restoredFinancing.map((row) => ({ ...row }))).toEqual(
            snapshot.financing
              .map((row) => ({
                signal_id: row.signalId,
                company_id: row.companyId,
                revision_id: row.revisionId,
                amount: row.amount,
                currency: row.currency,
                investors: row.investors,
              }))
              .sort((a, b) => a.signal_id.localeCompare(b.signal_id)),
          );
        }
        // Appended revisions/transfers/audits and retirement remain historical here;
        // this temporary reconstruction is never exposed through application APIs.
        throw abort;
      }),
    ).rejects.toBe(abort);
    // The rehearsal itself commits nothing; the actual merged state still works.
    expect((await companies.profile(viewer, source.id)).company.id).toBe(
      survivor.id,
    );
    expect(
      (await signals.workspace(viewer, survivor.id)).signals[0].signal.version,
    ).toBe(2);
    expect(
      (await signals.financingHistory(viewer, survivor.id)).rounds,
    ).toHaveLength(1);
    expect(
      (await companies.profile(viewer, survivor.id)).fields.sector.value,
    ).toBe("TEST source sector");
  });
});
