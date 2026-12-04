import { describe, expect, it, vi } from "vitest";
import type { createDurableJobsService } from "../application/jobs";
import type { createCompanyService } from "../application/service";
import type { Actor } from "../domain/types";
import { createCompanyHttpHandler } from "./http";

const actor: Actor = {
  userId: "TEST_admin",
  firmId: "11111111-1111-4111-8111-111111111111",
  role: "admin",
};
function fixture() {
  const jobsService = {
    workspace: vi.fn(async () => ({ jobs: [], enabled: false })),
    enqueue: vi.fn(async () => ({})),
    replay: vi.fn(async () => ({})),
  };
  return {
    jobsService,
    handle: createCompanyHttpHandler({
      session: async () => ({
        actor,
        service: {} as ReturnType<typeof createCompanyService>,
        jobsService: jobsService as unknown as ReturnType<
          typeof createDurableJobsService
        >,
      }),
      logError: vi.fn(),
    }),
  };
}
const post = (origin = "http://localhost") =>
  new Request(
    "http://localhost/api/company-intelligence/companies/company/jobs/",
    {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ reason: "TEST resume safely" }),
    },
  );
describe("durable jobs HTTP", () => {
  it("routes uncached authenticated workspace, enqueue and replay", async () => {
    const f = fixture();
    const read = await f.handle(
      new Request(
        "http://localhost/api/company-intelligence/companies/company/jobs/",
      ),
      ["companies", "company", "jobs"],
    );
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toContain("no-store");
    expect(
      (await f.handle(post(), ["companies", "company", "jobs"])).status,
    ).toBe(200);
    expect(
      (
        await f.handle(post(), [
          "companies",
          "company",
          "jobs",
          "job",
          "replay",
        ])
      ).status,
    ).toBe(200);
    expect(f.jobsService.workspace).toHaveBeenCalledWith(actor, "company");
    expect(f.jobsService.enqueue).toHaveBeenCalledWith(actor, "company", {
      reason: "TEST resume safely",
    });
    expect(f.jobsService.replay).toHaveBeenCalledWith(actor, "company", "job", {
      reason: "TEST resume safely",
    });
  });
  it("blocks cross-origin job changes without calling persistence", async () => {
    const f = fixture();
    for (const path of [
      ["companies", "company", "jobs"],
      ["companies", "company", "jobs", "job", "replay"],
    ])
      expect((await f.handle(post("https://other.example"), path)).status).toBe(
        403,
      );
    expect(f.jobsService.enqueue).not.toHaveBeenCalled();
    expect(f.jobsService.replay).not.toHaveBeenCalled();
  });
});
