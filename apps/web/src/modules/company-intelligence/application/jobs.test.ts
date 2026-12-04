import { describe, expect, it, vi } from "vitest";
import type { DurableJobsRepository } from "../domain/jobs-types";
import { createDurableJobsService } from "./jobs";

const actor = {
  userId: "admin",
  firmId: "11111111-1111-4111-8111-111111111111",
  role: "admin" as const,
};
const company = "22222222-2222-4222-8222-222222222222",
  requestId = "33333333-3333-4333-8333-333333333333";
function setup(enabled = true) {
  const repository = {
    workspace: vi
      .fn()
      .mockResolvedValue({ jobs: [], capabilities: [], publications: [] }),
    enqueue: vi.fn().mockResolvedValue({ id: requestId }),
    replay: vi.fn().mockResolvedValue({ id: requestId }),
  } as unknown as DurableJobsRepository;
  return {
    repository,
    service: createDurableJobsService({
      repository,
      enabled,
      clock: { id: () => requestId, now: () => "2026-10-25T00:00:00.000Z" },
    }),
  };
}
describe("durable refresh application", () => {
  it("keeps workspace visible while execution is disabled", async () => {
    const { service } = setup(false);
    expect(await service.workspace(actor, company)).toEqual({
      enabled: false,
      jobs: [],
      capabilities: [],
      publications: [],
    });
  });
  it("requires administrators for every operation", async () => {
    const { service, repository } = setup();
    for (const role of ["viewer", "contributor"] as const) {
      await expect(
        service.workspace({ ...actor, role }, company),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        service.enqueue({ ...actor, role }, company, { requestId }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        service.replay({ ...actor, role }, company, requestId, {
          requestId,
          expectedVersion: 1,
          reason: "Retry",
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(repository.enqueue).not.toHaveBeenCalled();
  });
  it("rejects disabled writes before reaching persistence", async () => {
    const { service, repository } = setup(false);
    await expect(
      service.enqueue(actor, company, { requestId }),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      service.replay(actor, company, requestId, {
        requestId,
        expectedVersion: 1,
        reason: "Retry",
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(repository.enqueue).not.toHaveBeenCalled();
  });
  it("rejects arbitrary fixture payload and requires replay reason/version", async () => {
    const { service } = setup();
    await expect(
      service.enqueue(actor, company, { requestId, payload: "external" }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      service.replay(actor, company, requestId, {
        requestId,
        expectedVersion: 0,
        reason: " ",
      }),
    ).rejects.toMatchObject({ code: "invalid" });
  });
  it("binds idempotency fingerprints to operation identity and replay content", async () => {
    const { service, repository } = setup();
    await service.enqueue(actor, company, { requestId });
    expect(repository.enqueue).toHaveBeenCalledWith(
      actor,
      company,
      requestId,
      JSON.stringify(["enqueue", company]),
      "2026-10-25T00:00:00.000Z",
    );
    await service.replay(actor, company, requestId, {
      requestId,
      expectedVersion: 3,
      reason: "  Retry fixture  ",
    });
    expect(repository.replay).toHaveBeenCalledWith(
      actor,
      company,
      requestId,
      3,
      "Retry fixture",
      requestId,
      JSON.stringify(["replay", company, requestId, 3, "Retry fixture"]),
      "2026-10-25T00:00:00.000Z",
    );
  });
});
