import { describe, expect, it, vi } from "vitest";
import type { createCompanyService } from "../application/service";
import type { createSignalReviewsService } from "../application/signal-reviews";
import type { Actor } from "../domain/types";
import { createCompanyHttpHandler } from "./http";

const actor: Actor = {
  userId: "TEST_reviewer",
  firmId: "11111111-1111-4111-8111-111111111111",
  role: "contributor",
};
function fixture() {
  const reviewsService = {
    workspace: vi.fn(async () => ({ reports: [], transfers: [] })),
    report: vi.fn(async () => ({})),
    resolveReport: vi.fn(async () => ({})),
    preview: vi.fn(async () => ({})),
    reassociate: vi.fn(async () => ({})),
  };
  return {
    reviewsService,
    handle: createCompanyHttpHandler({
      session: async () => ({
        actor,
        service: {} as ReturnType<typeof createCompanyService>,
        reviewsService: reviewsService as unknown as ReturnType<
          typeof createSignalReviewsService
        >,
      }),
      logError: vi.fn(),
    }),
  };
}
const post = (origin = "http://localhost") =>
  new Request(
    "http://localhost/api/company-intelligence/companies/source/signals/signal/reports",
    {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ reason: "TEST wrong company" }),
    },
  );
describe("signal review HTTP boundary", () => {
  it("routes report, preview, move and resolution to authenticated services", async () => {
    const f = fixture();
    for (const [resource, action, method, status] of [
      ["signals", "reports", "report", 201],
      ["signals", "reassociation-preview", "preview", 200],
      ["signals", "reassociation", "reassociate", 200],
      ["signal-reports", "resolution", "resolveReport", 200],
    ] as const) {
      const response = await f.handle(post(), [
        "companies",
        "source",
        resource,
        "item",
        action,
      ]);
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(f.reviewsService[method]).toHaveBeenCalledWith(
        actor,
        "source",
        "item",
        { reason: "TEST wrong company" },
      );
    }
  });
  it("lists reviews privately and blocks cross-origin preview and mutations", async () => {
    const f = fixture();
    expect(
      (
        await f.handle(
          new Request(
            "http://localhost/api/company-intelligence/companies/source/signal-reviews",
          ),
          ["companies", "source", "signal-reviews"],
        )
      ).status,
    ).toBe(200);
    expect(f.reviewsService.workspace).toHaveBeenCalledWith(actor, "source");
    for (const action of ["reports", "reassociation-preview", "reassociation"])
      expect(
        (
          await f.handle(post("https://other.example"), [
            "companies",
            "source",
            "signals",
            "item",
            action,
          ])
        ).status,
      ).toBe(403);
    expect(f.reviewsService.preview).not.toHaveBeenCalled();
    expect(f.reviewsService.report).not.toHaveBeenCalled();
    expect(f.reviewsService.reassociate).not.toHaveBeenCalled();
  });
});
