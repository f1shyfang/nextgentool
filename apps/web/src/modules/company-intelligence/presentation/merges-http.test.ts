import { describe, expect, it, vi } from "vitest";
import type { createCompanyMergesService } from "../application/merges";
import type { createCompanyService } from "../application/service";
import type { Actor } from "../domain/types";
import { createCompanyHttpHandler } from "./http";

const actor: Actor = {
  userId: "TEST_admin",
  firmId: "11111111-1111-4111-8111-111111111111",
  role: "admin",
};
function fixture() {
  const mergesService = {
    preview: vi.fn(async () => ({ digest: "preview" })),
    merge: vi.fn(async () => ({ survivorCompanyId: "target" })),
  };
  const handle = createCompanyHttpHandler({
    session: async () => ({
      actor,
      service: {} as ReturnType<typeof createCompanyService>,
      mergesService: mergesService as unknown as ReturnType<
        typeof createCompanyMergesService
      >,
    }),
    logError: vi.fn(),
  });
  return { handle, mergesService };
}
function post(origin = "http://localhost") {
  return new Request(
    "http://localhost/api/company-intelligence/company-merges",
    {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        sourceCompanyId: "source",
        survivorCompanyId: "target",
      }),
    },
  );
}
describe("company merge HTTP", () => {
  it("routes authenticated preview and commit with uncached responses", async () => {
    const f = fixture();
    expect((await f.handle(post(), ["company-merges", "preview"])).status).toBe(
      200,
    );
    const response = await f.handle(post(), ["company-merges"]);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(f.mergesService.preview).toHaveBeenCalledWith(actor, {
      sourceCompanyId: "source",
      survivorCompanyId: "target",
    });
    expect(f.mergesService.merge).toHaveBeenCalledWith(actor, {
      sourceCompanyId: "source",
      survivorCompanyId: "target",
    });
  });
  it("rejects cross-origin preview and commit without invoking the service", async () => {
    const f = fixture();
    for (const path of [["company-merges"], ["company-merges", "preview"]])
      expect((await f.handle(post("https://other.example"), path)).status).toBe(
        403,
      );
    expect(f.mergesService.preview).not.toHaveBeenCalled();
    expect(f.mergesService.merge).not.toHaveBeenCalled();
    expect((await f.handle(post(), ["company-merges", "unknown"])).status).toBe(
      404,
    );
  });
});
