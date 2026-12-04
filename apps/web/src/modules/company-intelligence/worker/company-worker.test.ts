import { describe, expect, it, vi } from "vitest";
import type { DurableJobsRepository } from "../domain/jobs-types";
import {
  parseCompanyWorkerConfig,
  runCompanyWorkerBatch,
} from "./company-worker";

describe("company worker runtime", () => {
  it("can consume publications without enabling fixture ingestion", async () => {
    const repository = {
      claim: vi.fn(),
      consumePublications: vi.fn().mockResolvedValue(2),
    } as unknown as DurableJobsRepository;
    expect(
      await runCompanyWorkerBatch({
        repository,
        now: () => "now",
        leaseMs: 10000,
        batchSize: 10,
        concurrency: 1,
        processJobs: false,
      }),
    ).toEqual({ completed: 0, publications: 2 });
    expect(repository.claim).not.toHaveBeenCalled();
  });
  it("is disabled by default and bounds resource settings", () => {
    expect(parseCompanyWorkerConfig({})).toMatchObject({
      enabled: false,
      fixturesEnabled: false,
      concurrency: 1,
    });
    expect(() =>
      parseCompanyWorkerConfig({ COMPANY_WORKER_ENABLED: "yes" }),
    ).toThrow();
    expect(() =>
      parseCompanyWorkerConfig({ COMPANY_WORKER_CONCURRENCY: "5" }),
    ).toThrow();
    expect(() =>
      parseCompanyWorkerConfig({ COMPANY_WORKER_LEASE_MS: "0" }),
    ).toThrow();
  });
  it("resumes from the checkpoint and safely consumes internal publications", async () => {
    const lease = { job: { checkpoint: 1 }, token: "lease" };
    const repository = {
      claim: vi.fn().mockResolvedValueOnce(lease).mockResolvedValue(null),
      commitPage: vi.fn().mockResolvedValue(true),
      consumePublications: vi.fn().mockResolvedValue(1),
    } as unknown as DurableJobsRepository;
    const result = await runCompanyWorkerBatch({
      repository,
      now: () => "2026-10-25T00:00:00Z",
      leaseMs: 10000,
      batchSize: 2,
      concurrency: 1,
    });
    expect(result).toEqual({ completed: 1, publications: 1 });
    expect(repository.commitPage).toHaveBeenCalledTimes(1);
  });
  it("stops a fenced lease and retries failures using safe error codes", async () => {
    const repository = {
      claim: vi
        .fn()
        .mockResolvedValueOnce({ job: { checkpoint: 0 }, token: "lease" }),
      commitPage: vi
        .fn()
        .mockRejectedValue(new Error("sensitive provider text")),
      fail: vi.fn().mockResolvedValue(true),
      consumePublications: vi.fn().mockResolvedValue(0),
    } as unknown as DurableJobsRepository;
    await runCompanyWorkerBatch({
      repository,
      now: () => "now",
      leaseMs: 10000,
      batchSize: 1,
      concurrency: 1,
    });
    expect(repository.fail).toHaveBeenCalledWith(
      expect.anything(),
      "now",
      "transient",
      true,
    );
  });
  it("does not claim more work after a shutdown signal", async () => {
    const repository = {
      claim: vi.fn(),
      consumePublications: vi.fn().mockResolvedValue(0),
    } as unknown as DurableJobsRepository;
    await runCompanyWorkerBatch({
      repository,
      now: () => "now",
      leaseMs: 10000,
      batchSize: 10,
      concurrency: 2,
      shouldStop: () => true,
    });
    expect(repository.claim).not.toHaveBeenCalled();
  });
  it("does not count a cancelled final-page commit as completed", async () => {
    const repository = {
      claim: vi
        .fn()
        .mockResolvedValue({ job: { checkpoint: 1 }, token: "lease" }),
      commitPage: vi.fn().mockResolvedValue(false),
      consumePublications: vi.fn().mockResolvedValue(0),
    } as unknown as DurableJobsRepository;
    const result = await runCompanyWorkerBatch({
      repository,
      now: () => "2026-10-25T00:00:00.000Z",
      leaseMs: 30000,
      batchSize: 1,
      concurrency: 1,
    });
    expect(result.completed).toBe(0);
  });
});
