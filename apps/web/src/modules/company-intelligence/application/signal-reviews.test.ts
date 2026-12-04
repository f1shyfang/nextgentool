import { describe, expect, it, vi } from "vitest";
import type {
  ReviewRepository,
  ReviewTransaction,
  SignalReport,
  SignalTransfer,
} from "../domain/signal-review-types";
import type { SignalDetail } from "../domain/signal-types";
import { type Actor, CompanyError } from "../domain/types";
import { createSignalReviewsService } from "./signal-reviews";

const sourceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const targetId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const signalId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const revisionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const actor: Actor = { userId: "analyst", firmId: "firm", role: "contributor" };
function setup() {
  let counter = 0;
  const now = "2026-10-24T00:00:00.000Z";
  const clock = {
    now: () => now,
    id: () => `eeeeeeee-eeee-4eee-8eee-${String(++counter).padStart(12, "0")}`,
  };
  let detail: SignalDetail = {
    signal: {
      id: signalId,
      companyId: sourceId,
      firmId: actor.firmId,
      version: 1,
      duplicateKey: "key",
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    },
    revisions: [
      {
        id: revisionId,
        firmId: actor.firmId,
        companyId: sourceId,
        signalId,
        revision: 1,
        payload: {
          category: "financing",
          title: "Seed financing",
          summary: "Announcement",
          eventDate: { precision: "month", value: "2026-02" },
          sources: [
            {
              title: "Source",
              url: "https://example.com",
              publishedOn: null,
              observedAt: now,
            },
          ],
          status: "verified",
          financing: {
            roundType: "seed",
            amount: "123.4567",
            currency: "USD",
            investors: [],
            valuation: null,
            valuationKind: null,
          },
        },
        material: true,
        reason: "Initial",
        createdBy: actor.userId,
        createdAt: now,
      },
    ],
  };
  const reports: SignalReport[] = [];
  const transfers: SignalTransfer[] = [];
  const tx: ReviewTransaction = {
    getCompany: vi.fn(async (id) =>
      [sourceId, targetId].includes(id)
        ? {
            id,
            firmId: actor.firmId,
            name: id === sourceId ? "Source" : "Target",
            domain: null,
            version: 1,
            createdAt: now,
            updatedAt: now,
          }
        : null,
    ),
    getSignal: vi.fn(async (companyId, id) =>
      companyId === detail.signal.companyId && id === signalId ? detail : null,
    ),
    listSignals: vi.fn(async () => [detail]),
    findDuplicate: vi.fn(async () => null),
    insertSignal: vi.fn(),
    saveSignal: vi.fn(),
    appendRevision: vi.fn(async (revision) => {
      detail.revisions.push(revision);
    }),
    replaceFinancing: vi.fn(),
    financingHistory: vi.fn(async () => []),
    bumpVersion: vi.fn(),
    appendAudit: vi.fn(),
    listReports: vi.fn(async () => reports),
    getReport: vi.fn(
      async (_, id) => reports.find((report) => report.id === id) ?? null,
    ),
    insertReport: vi.fn(async (report) => {
      reports.push(report);
    }),
    saveReport: vi.fn(async (report) => {
      reports[reports.findIndex((item) => item.id === report.id)] = report;
    }),
    moveSignal: vi.fn(async (_, moved) => {
      detail = { ...detail, signal: moved };
    }),
    listTransfers: vi.fn(async () => transfers),
    insertTransfer: vi.fn(async (transfer) => {
      transfers.push(transfer);
    }),
  };
  const replay = new Map<string, { fingerprint: string; result: unknown }>();
  const repository: ReviewRepository = {
    async read(_, operation) {
      return operation(tx);
    },
    async write(_, id, fingerprint, operation) {
      const cached = replay.get(id);
      if (cached) {
        if (cached.fingerprint !== fingerprint)
          throw new CompanyError("conflict", "Request reused");
        return structuredClone(cached.result) as Awaited<
          ReturnType<typeof operation>
        >;
      }
      const result = await operation(tx);
      replay.set(id, { fingerprint, result: structuredClone(result) });
      return result;
    },
  };
  const service = createSignalReviewsService({ repository, clock });
  const moveInput = () => ({
    requestId: clock.id(),
    targetCompanyId: targetId,
    expectedCompanyVersion: 1,
    expectedTargetCompanyVersion: 1,
    expectedSignalVersion: 1,
    reason: "Announcement belongs to Target",
  });
  const report = () =>
    service.report(actor, sourceId, signalId, {
      requestId: clock.id(),
      expectedSignalVersion: detail.signal.version,
      kind: "incorrect_company",
      reason: "Wrong business",
    });
  return {
    service,
    tx,
    clock,
    detail: () => detail,
    moveInput,
    report,
    reports,
    transfers,
  };
}
describe("signal review service", () => {
  it("records the exact reported revision and audit without changing the signal", async () => {
    const test = setup();
    const result = await test.report();
    expect(result.reports[0]).toMatchObject({
      companyId: sourceId,
      signalId,
      revisionId,
      title: "Seed financing",
      status: "open",
      version: 1,
    });
    expect(test.tx.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "signal.reported",
        detail: expect.objectContaining({ revisionId }),
      }),
    );
    expect(test.tx.saveSignal).not.toHaveBeenCalled();
  });
  it("preserves the report and transfer title snapshots after subsequent title corrections", async () => {
    const test = setup();
    await test.report();
    await test.service.reassociate(actor, sourceId, signalId, test.moveInput());
    test.detail().revisions.push({
      ...test.detail().revisions[1],
      id: test.clock.id(),
      revision: 3,
      payload: {
        ...test.detail().revisions[1].payload,
        title: "Corrected title",
      },
    });
    test.detail().signal.version = 3;
    expect(test.reports[0].title).toBe("Seed financing");
    expect(test.transfers[0].title).toBe("Seed financing");
  });
  it("requires a correction before resolution but allows justified dismissal", async () => {
    const test = setup();
    await test.report();
    const input = {
      requestId: test.clock.id(),
      expectedReportVersion: 1,
      status: "resolved",
      reason: "Reviewed evidence",
    };
    await expect(
      test.service.resolveReport(actor, sourceId, test.reports[0].id, input),
    ).rejects.toMatchObject({ code: "conflict" });
    const result = await test.service.resolveReport(
      actor,
      sourceId,
      test.reports[0].id,
      { ...input, status: "dismissed" },
    );
    expect(result.reports[0]).toMatchObject({
      status: "dismissed",
      version: 2,
      resolvedBy: actor.userId,
      resolutionReason: input.reason,
    });
    await expect(
      test.service.resolveReport(actor, sourceId, test.reports[0].id, {
        ...input,
        requestId: test.clock.id(),
        status: "dismissed",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("previews scoped destination identity, versions and financing without writes", async () => {
    const test = setup();
    expect(
      await test.service.preview(actor, sourceId.toUpperCase(), signalId, {
        targetCompanyId: targetId.toUpperCase(),
      }),
    ).toMatchObject({
      sourceCompany: { id: sourceId, version: 1 },
      targetCompany: { id: targetId, name: "Target" },
      signalVersion: 1,
      revisionId,
      hasFinancing: true,
    });
    expect(test.tx.moveSignal).not.toHaveBeenCalled();
    await expect(
      test.service.preview(actor, sourceId, signalId, {
        targetCompanyId: sourceId,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      test.service.preview(actor, sourceId, signalId, {
        targetCompanyId: revisionId,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
  it("moves current association, retains original revision and sources, rebuilds financing and audits both companies", async () => {
    const test = setup();
    const original = structuredClone(test.detail().revisions[0]);
    const input = test.moveInput();
    await test.service.reassociate(actor, sourceId, signalId, input);
    expect(test.detail().signal).toMatchObject({
      companyId: targetId,
      version: 2,
    });
    expect(test.detail().revisions[0]).toEqual(original);
    expect(test.detail().revisions[1]).toMatchObject({
      companyId: targetId,
      revision: 2,
      payload: original.payload,
      material: true,
      reason: input.reason,
    });
    expect(test.tx.replaceFinancing).toHaveBeenNthCalledWith(
      1,
      sourceId,
      signalId,
      null,
    );
    expect(test.tx.replaceFinancing).toHaveBeenNthCalledWith(
      2,
      targetId,
      signalId,
      expect.objectContaining({
        companyId: targetId,
        amount: "123.4567",
        dateStart: "2026-02-01",
      }),
    );
    expect(test.tx.bumpVersion).toHaveBeenCalledWith(
      sourceId,
      1,
      test.clock.now(),
    );
    expect(test.tx.bumpVersion).toHaveBeenCalledWith(
      targetId,
      1,
      test.clock.now(),
    );
    expect(test.tx.appendAudit).toHaveBeenCalledTimes(2);
    expect(test.transfers[0]).toMatchObject({
      fromCompanyId: sourceId,
      toCompanyId: targetId,
      title: "Seed financing",
      fromCompanyName: "Source",
      toCompanyName: "Target",
    });
  });
  it("resolves the original report after moving by locating the actual current head", async () => {
    const test = setup();
    await test.report();
    await test.service.reassociate(actor, sourceId, signalId, test.moveInput());
    await test.service.resolveReport(actor, sourceId, test.reports[0].id, {
      requestId: test.clock.id(),
      expectedReportVersion: 1,
      status: "resolved",
      reason: "Moved to correct company",
    });
    expect(test.reports[0].status).toBe("resolved");
  });
  it("follows multi-hop reassociations and terminates transfer cycles without stale proof", async () => {
    const test = setup();
    await test.report();
    const third = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const transfer = (
      fromCompanyId: string,
      toCompanyId: string,
    ): SignalTransfer => ({
      id: test.clock.id(),
      firmId: actor.firmId,
      signalId,
      fromCompanyId,
      toCompanyId,
      title: "Seed financing",
      fromCompanyName: "From",
      toCompanyName: "To",
      reason: "Correct company",
      createdBy: actor.userId,
      createdAt: test.clock.now(),
    });
    test.transfers.push(
      transfer(sourceId, targetId),
      transfer(targetId, sourceId),
      transfer(targetId, third),
    );
    vi.mocked(test.tx.listTransfers).mockImplementation(async (id) =>
      test.transfers.filter(
        (item) => item.fromCompanyId === id || item.toCompanyId === id,
      ),
    );
    test.detail().signal.companyId = third;
    const input = {
      requestId: test.clock.id(),
      expectedReportVersion: 1,
      status: "resolved",
      reason: "Reviewed current association",
    };
    await expect(
      test.service.resolveReport(actor, sourceId, test.reports[0].id, input),
    ).rejects.toMatchObject({ code: "conflict" });
    test.detail().revisions.push({
      ...test.detail().revisions[0],
      id: third,
      companyId: third,
      revision: 2,
    });
    test.detail().signal.version = 2;
    await test.service.resolveReport(
      actor,
      sourceId,
      test.reports[0].id,
      input,
    );
    expect(test.reports[0].status).toBe("resolved");
    expect(test.tx.listTransfers).toHaveBeenCalledWith(targetId);
  });
  it("requires fresh source, destination and signal versions before any mutation", async () => {
    for (const field of [
      "expectedCompanyVersion",
      "expectedTargetCompanyVersion",
      "expectedSignalVersion",
    ]) {
      const test = setup();
      await expect(
        test.service.reassociate(actor, sourceId, signalId, {
          ...test.moveInput(),
          [field]: 2,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(test.tx.moveSignal).not.toHaveBeenCalled();
      expect(test.tx.replaceFinancing).not.toHaveBeenCalled();
    }
  });
  it("blocks duplicate destination events unless explicitly justified", async () => {
    const test = setup();
    vi.mocked(test.tx.findDuplicate).mockResolvedValue({
      ...test.detail().signal,
      companyId: targetId,
    });
    const input = test.moveInput();
    await expect(
      test.service.reassociate(actor, sourceId, signalId, input),
    ).rejects.toMatchObject({ code: "conflict" });
    await test.service.reassociate(actor, sourceId, signalId, {
      ...input,
      duplicateReason: "Separate tranche with identical terms",
    });
    expect(test.tx.appendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({
          duplicateReason: "Separate tranche with identical terms",
        }),
      }),
    );
  });
  it("replays canonical request IDs after a move and rejects changed reuse", async () => {
    const test = setup();
    const input = test.moveInput();
    const first = await test.service.reassociate(
      actor,
      sourceId.toUpperCase(),
      signalId.toUpperCase(),
      { ...input, requestId: input.requestId.toUpperCase() },
    );
    expect(
      await test.service.reassociate(actor, sourceId, signalId, input),
    ).toEqual(first);
    expect(test.tx.moveSignal).toHaveBeenCalledTimes(1);
    await expect(
      test.service.reassociate(actor, sourceId, signalId, {
        ...input,
        reason: "Changed reason",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("enforces writer permissions and strict validation across mutations", async () => {
    const test = setup();
    const viewer = { ...actor, role: "viewer" as const };
    for (const action of [
      () => test.service.report(viewer, sourceId, signalId, {}),
      () => test.service.resolveReport(viewer, sourceId, revisionId, {}),
      () => test.service.reassociate(viewer, sourceId, signalId, {}),
    ])
      await expect(action()).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      test.service.reassociate(actor, sourceId, signalId, {
        ...test.moveInput(),
        unexpected: true,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      test.service.report(actor, sourceId, signalId, {
        requestId: test.clock.id(),
        expectedSignalVersion: 2,
        kind: "duplicate",
        reason: "Duplicate",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      test.service.workspace(actor, revisionId),
    ).rejects.toMatchObject({ code: "not_found" });
  });
  it("does not restore ineligible financing when reassociating a retracted signal", async () => {
    const test = setup();
    test.detail().revisions[0].payload.status = "retracted";
    await test.service.reassociate(actor, sourceId, signalId, test.moveInput());
    expect(test.tx.replaceFinancing).toHaveBeenNthCalledWith(
      2,
      targetId,
      signalId,
      null,
    );
  });
});
