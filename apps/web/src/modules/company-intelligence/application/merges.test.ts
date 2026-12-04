import { describe, expect, it, vi } from "vitest";
import type {
  MergeRepository,
  MergeState,
  MergeTransaction,
} from "../domain/merge-types";
import type { SignalDetail } from "../domain/signal-types";
import type { Actor, Override } from "../domain/types";
import { createCompanyMergesService } from "./merges";

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture");
  return value;
}

const sourceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const survivorId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const requestId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const sourcePinId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const survivorPinId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const now = "2026-10-24T00:00:00.000Z";
const actor: Actor = { userId: "admin", firmId: "firm", role: "admin" };
function setup() {
  const states = [sourceId, survivorId].map(
    (id): MergeState => ({
      company: {
        id,
        firmId: actor.firmId,
        name: id === sourceId ? "Source" : "Survivor",
        domain: null,
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
      assertions: [],
      overrides: [],
      reports: [],
      transfers: [],
      audits: [],
      redirects: [],
    }),
  );
  const source = required(states[0]);
  const survivor = required(states[1]);
  const signals = new Map<string, SignalDetail[]>([
    [sourceId, []],
    [survivorId, []],
  ]);
  let sequence = 0;
  const tx = {
    mergeState: vi.fn(
      async (id: string) =>
        states.find((state) => state.company.id === id) ?? null,
    ),
    listSignals: vi.fn(async (id: string) => signals.get(id) ?? []),
    financingHistory: vi.fn(async () => []),
    mergeFacts: vi.fn(async () => {}),
    replaceFinancing: vi.fn(async () => {}),
    moveSignal: vi.fn(async () => {}),
    appendRevision: vi.fn(async () => {}),
    insertTransfer: vi.fn(async () => {}),
    bumpVersion: vi.fn(async () => {}),
    insertMerge: vi.fn(async () => {}),
    retireCompany: vi.fn(async () => {}),
    appendAudit: vi.fn(async () => {}),
  };
  const repository: MergeRepository = {
    read: async (_actor, operation) =>
      operation(tx as unknown as MergeTransaction),
    write: vi.fn(async (_actor, _request, _fingerprint, operation) =>
      operation(tx as unknown as MergeTransaction),
    ),
  };
  const service = createCompanyMergesService({
    repository,
    clock: {
      now: () => now,
      id: () =>
        `ffffffff-ffff-4fff-8fff-${String(++sequence).padStart(12, "0")}`,
    },
  });
  const previewInput = {
    sourceCompanyId: sourceId,
    survivorCompanyId: survivorId,
  };
  async function input() {
    const preview = await service.preview(actor, previewInput);
    return {
      ...previewInput,
      requestId,
      expectedSourceVersion: 1,
      expectedSurvivorVersion: 1,
      digest: preview.digest,
      reason: "Duplicate company confirmed",
      decisions: [] as { field: "sector"; overrideId: string | null }[],
    };
  }
  function pin(companyId: string, id: string): Override {
    return {
      id,
      companyId,
      firmId: actor.firmId,
      field: "sector",
      assertionId: id,
      active: true,
      reason: "Reviewed",
      createdBy: actor.userId,
      createdAt: now,
    };
  }
  function signal(companyId: string, id = requestId): SignalDetail {
    return {
      signal: {
        id,
        firmId: actor.firmId,
        companyId,
        version: 1,
        duplicateKey: "same",
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      },
      revisions: [
        {
          id: sourcePinId,
          firmId: actor.firmId,
          companyId,
          signalId: id,
          revision: 1,
          material: true,
          reason: "Initial",
          createdBy: actor.userId,
          createdAt: now,
          payload: {
            title: "Seed",
            summary: "Funding",
            category: "financing",
            status: "verified",
            eventDate: { precision: "month", value: "2026-02" },
            sources: [
              {
                url: "https://example.com",
                title: "Announcement",
                publishedOn: null,
                observedAt: now,
              },
            ],
            financing: {
              roundType: "seed",
              amount: "9007199254740993.1234",
              currency: "USD",
              investors: ["Firm"],
              valuation: null,
              valuationKind: null,
            },
          },
        },
      ],
    };
  }
  return {
    service,
    source,
    survivor,
    signals,
    tx,
    repository,
    previewInput,
    input,
    pin,
    signal,
  };
}
describe("company merge service", () => {
  it("requires admin for previews and commits", async () => {
    const fixture = setup();
    const input = await fixture.input();
    for (const role of ["viewer", "contributor"] as const) {
      await expect(
        fixture.service.preview({ ...actor, role }, fixture.previewInput),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        fixture.service.merge({ ...actor, role }, input),
      ).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(fixture.repository.write).not.toHaveBeenCalled();
  });
  it("rejects self merges, unavailable firms and strict invalid input", async () => {
    const fixture = setup();
    await expect(
      fixture.service.preview(actor, {
        sourceCompanyId: sourceId,
        survivorCompanyId: sourceId,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      fixture.service.preview(actor, { ...fixture.previewInput, extra: true }),
    ).rejects.toMatchObject({ code: "invalid" });
    fixture.survivor.company.firmId = "other";
    await expect(
      fixture.service.preview(actor, fixture.previewInput),
    ).rejects.toMatchObject({ code: "not_found" });
  });
  it("hashes child changes even when company versions do not change", async () => {
    const fixture = setup();
    fixture.source.reports.push({ id: "report", status: "open" });
    const input = await fixture.input();
    fixture.source.reports[0] = { id: "report", status: "dismissed" };
    await expect(fixture.service.merge(actor, input)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(fixture.tx.mergeFacts).not.toHaveBeenCalled();
  });
  it("hashes signals, revisions, financing, pins and audit snapshots", async () => {
    const fixture = setup();
    fixture.signals.set(sourceId, [fixture.signal(sourceId)]);
    const first = await fixture.service.preview(actor, fixture.previewInput);
    required(
      required(required(fixture.signals.get(sourceId))[0]).revisions[0],
    ).payload.summary = "Changed";
    const second = await fixture.service.preview(actor, fixture.previewInput);
    expect(second.digest).not.toBe(first.digest);
    fixture.tx.financingHistory.mockResolvedValueOnce([
      { id: "changed" },
    ] as never);
    expect(
      (await fixture.service.preview(actor, fixture.previewInput)).digest,
    ).not.toBe(second.digest);
  });
  it("canonicalizes unordered child records", async () => {
    const fixture = setup();
    fixture.source.reports.push({ id: "one" }, { id: "two" });
    const first = await fixture.service.preview(actor, fixture.previewInput);
    fixture.source.reports.reverse();
    expect(
      (await fixture.service.preview(actor, fixture.previewInput)).digest,
    ).toBe(first.digest);
  });
  it("checks both versions before mutations", async () => {
    const fixture = setup();
    const input = await fixture.input();
    await expect(
      fixture.service.merge(actor, { ...input, expectedSurvivorVersion: 2 }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      fixture.service.merge(actor, { ...input, expectedSourceVersion: 2 }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(fixture.tx.mergeFacts).not.toHaveBeenCalled();
  });
  it("requires exactly one valid decision per conflicting active pin, even with identical values", async () => {
    const fixture = setup();
    fixture.source.overrides.push(fixture.pin(sourceId, sourcePinId));
    fixture.survivor.overrides.push(fixture.pin(survivorId, survivorPinId));
    const input = await fixture.input();
    expect(
      (await fixture.service.preview(actor, fixture.previewInput))
        .overrideConflicts,
    ).toHaveLength(1);
    for (const decisions of [
      [],
      [{ field: "sector", overrideId: requestId }],
      [
        { field: "sector", overrideId: null },
        { field: "sector", overrideId: null },
      ],
      [{ field: "description", overrideId: null }],
    ])
      await expect(
        fixture.service.merge(actor, { ...input, decisions }),
      ).rejects.toMatchObject({ code: "invalid" });
    await fixture.service.merge(actor, {
      ...input,
      decisions: [{ field: "sector", overrideId: null }],
    });
    expect(fixture.tx.mergeFacts).toHaveBeenCalledWith(sourceId, survivorId, [
      { field: "sector", overrideId: null },
    ]);
  });
  it("preserves source only pins and rejects extraneous decisions", async () => {
    const fixture = setup();
    fixture.source.overrides.push(fixture.pin(sourceId, sourcePinId));
    const input = await fixture.input();
    await expect(
      fixture.service.merge(actor, {
        ...input,
        decisions: [{ field: "sector", overrideId: sourcePinId }],
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    await fixture.service.merge(actor, input);
    expect(fixture.tx.insertMerge).toHaveBeenCalledWith(
      expect.objectContaining({
        after: expect.objectContaining({
          selectedOverrides: [{ field: "sector", overrideId: sourcePinId }],
        }),
      }),
    );
  });
  it("retains matching signals separately with explicit acknowledgement", async () => {
    const fixture = setup();
    fixture.signals.set(sourceId, [fixture.signal(sourceId)]);
    fixture.signals.set(survivorId, [
      fixture.signal(survivorId, survivorPinId),
    ]);
    const input = await fixture.input();
    expect(
      (await fixture.service.preview(actor, fixture.previewInput))
        .duplicateSignals,
    ).toHaveLength(1);
    await expect(fixture.service.merge(actor, input)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(fixture.tx.moveSignal).not.toHaveBeenCalled();
    await fixture.service.merge(actor, {
      ...input,
      duplicateReason: "Keep independent evidence events",
    });
    expect(fixture.tx.moveSignal).toHaveBeenCalledTimes(1);
  });
  it("appends a transfer revision, rebuilds exact financing and records recovery snapshots", async () => {
    const fixture = setup();
    const original = fixture.signal(sourceId);
    fixture.signals.set(sourceId, [original]);
    const result = await fixture.service.merge(actor, await fixture.input());
    expect(result.survivorCompanyId).toBe(survivorId);
    expect(fixture.tx.appendRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: survivorId,
        revision: 2,
        payload: required(original.revisions[0]).payload,
      }),
    );
    expect(original.revisions).toHaveLength(1);
    expect(original.signal.companyId).toBe(sourceId);
    expect(fixture.tx.replaceFinancing).toHaveBeenNthCalledWith(
      1,
      sourceId,
      requestId,
      null,
    );
    expect(fixture.tx.replaceFinancing).toHaveBeenNthCalledWith(
      2,
      survivorId,
      requestId,
      expect.objectContaining({
        amount: "9007199254740993.1234",
        dateStart: "2026-02-01",
        dateEnd: "2026-02-28",
      }),
    );
    expect(fixture.tx.insertMerge).toHaveBeenCalledWith(
      expect.objectContaining({
        before: expect.objectContaining({
          source: expect.objectContaining({ signals: [original] }),
        }),
        after: expect.objectContaining({
          sourceVersion: 2,
          survivorVersion: 2,
          signalRevisions: [
            expect.objectContaining({
              signalId: requestId,
              previousRevisionId: sourcePinId,
              version: 2,
            }),
          ],
        }),
      }),
    );
    expect(fixture.tx.retireCompany).toHaveBeenCalledWith(
      sourceId,
      survivorId,
      result.mergeId,
      now,
    );
    expect(fixture.tx.appendAudit).toHaveBeenCalledTimes(2);
  });
  it("does not project retracted or disputed financing after a merge", async () => {
    for (const status of ["retracted", "disputed"] as const) {
      const fixture = setup();
      const detail = fixture.signal(sourceId);
      required(detail.revisions[0]).payload.status = status;
      fixture.signals.set(sourceId, [detail]);
      await fixture.service.merge(actor, await fixture.input());
      expect(fixture.tx.replaceFinancing).toHaveBeenLastCalledWith(
        survivorId,
        requestId,
        null,
      );
    }
  });
  it("propagates transactional failures without retiring or auditing success", async () => {
    const fixture = setup();
    fixture.tx.insertMerge.mockRejectedValueOnce(new Error("database failed"));
    await expect(
      fixture.service.merge(actor, await fixture.input()),
    ).rejects.toThrow("database failed");
    expect(fixture.tx.retireCompany).not.toHaveBeenCalled();
    expect(fixture.tx.appendAudit).not.toHaveBeenCalled();
  });
});
