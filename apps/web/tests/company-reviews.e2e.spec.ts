import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { type APIRequestContext, expect, test } from "@playwright/test";

const origin = { Origin: "http://127.0.0.1:4327" };
const base = "/api/company-intelligence/companies";
async function post(
  request: APIRequestContext,
  path: string,
  data: Record<string, unknown>,
) {
  return request.post(`${base}/${path}`, {
    headers: origin,
    data: { requestId: randomUUID(), ...data },
  });
}
async function seed(request: APIRequestContext) {
  const a = await post(request, "", {
    name: "TEST Report source",
    domain: "source.example.com",
  });
  expect(a.status()).toBe(201);
  const source = await a.json();
  const b = await post(request, "", {
    name: "TEST Correct company",
    domain: "target.example.com",
  });
  const target = await b.json();
  const s = await post(request, `${source.id}/signals/`, {
    expectedCompanyVersion: 1,
    payload: {
      category: "financing",
      title: "TEST Reviewed seed round",
      summary: "TEST Evidence originally attached to the wrong company.",
      eventDate: { precision: "month", value: "2026-01" },
      sources: [
        {
          title: "TEST Announcement",
          url: "https://example.com/seed",
          publishedOn: null,
          observedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      status: "unreviewed",
      financing: {
        roundType: "seed",
        amount: "2500000.1234",
        currency: "EUR",
        investors: ["TEST Ventures"],
        valuation: null,
        valuationKind: null,
      },
    },
  });
  expect(s.status()).toBe(201);
  const workspace = await s.json();
  return { source, target, detail: workspace.signals[0] };
}
test.beforeEach(async ({ request }) => {
  await request.post("/test/reset");
});

test("reports retain original revision and financing moves exactly once after lost response", async ({
  request,
}) => {
  const { source, target, detail } = await seed(request);
  const root = `${source.id}/signals/${detail.signal.id}`;
  const r = await post(request, `${root}/reports/`, {
    expectedSignalVersion: 1,
    kind: "incorrect_company",
    reason: "TEST Namesake company announcement",
  });
  expect(r.status()).toBe(201);
  const { reports } = await r.json();
  const premature = await post(
    request,
    `${source.id}/signal-reports/${reports[0].id}/resolution/`,
    {
      expectedReportVersion: 1,
      status: "resolved",
      reason: "TEST Not yet corrected",
    },
  );
  expect(premature.status()).toBe(409);
  const previewResponse = await request.post(
    `${base}/${root}/reassociation-preview/`,
    { headers: origin, data: { targetCompanyId: target.id } },
  );
  expect(previewResponse.status()).toBe(200);
  const preview = await previewResponse.json();
  expect(preview.hasFinancing).toBe(true);
  const moveBody = {
    requestId: randomUUID(),
    targetCompanyId: target.id,
    expectedCompanyVersion: preview.sourceCompany.version,
    expectedTargetCompanyVersion: preview.targetCompany.version,
    expectedSignalVersion: preview.signalVersion,
    reason: "TEST Reviewed source identifies the correct company",
  };
  const first = await post(request, `${root}/reassociation/`, moveBody);
  expect(first.status()).toBe(200);
  const replay = await post(request, `${root}/reassociation/`, moveBody);
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
  const oldWorkspace = await (
    await request.get(`${base}/${source.id}/signals/`)
  ).json();
  const newWorkspace = await (
    await request.get(`${base}/${target.id}/signals/`)
  ).json();
  expect(oldWorkspace.signals).toHaveLength(0);
  expect(newWorkspace.signals).toHaveLength(1);
  expect(newWorkspace.signals[0].revisions).toHaveLength(2);
  expect(newWorkspace.signals[0].revisions[0]).toEqual(detail.revisions[0]);
  expect(newWorkspace.signals[0].revisions[1].companyId).toBe(target.id);
  const sourceFinancing = await (
    await request.get(`${base}/${source.id}/financing/`)
  ).json();
  const targetFinancing = await (
    await request.get(`${base}/${target.id}/financing/`)
  ).json();
  expect(sourceFinancing.rounds).toHaveLength(0);
  expect(targetFinancing.rounds[0].amount).toBe("2500000.1234");
  const resolve = await post(
    request,
    `${source.id}/signal-reports/${reports[0].id}/resolution/`,
    {
      expectedReportVersion: 1,
      status: "resolved",
      reason: "TEST Association reviewed and corrected",
    },
  );
  expect(resolve.status()).toBe(200);
  const reviews = await resolve.json();
  expect(reviews.reports[0].revisionId).toBe(detail.revisions[0].id);
  expect(reviews.reports[0].status).toBe("resolved");
  expect(reviews.transfers).toHaveLength(1);
});

test("rejects a stale target preview and viewer writes without moving the signal", async ({
  request,
}) => {
  const { source, target, detail } = await seed(request);
  await request.post("/test/concurrent-save", {
    data: { companyId: target.id },
  });
  const body = {
    targetCompanyId: target.id,
    expectedCompanyVersion: 2,
    expectedTargetCompanyVersion: 1,
    expectedSignalVersion: 1,
    reason: "TEST Stale target",
  };
  const path = `${source.id}/signals/${detail.signal.id}/reassociation/`;
  expect((await post(request, path, body)).status()).toBe(409);
  await request.get("/test/viewer");
  expect((await post(request, path, body)).status()).toBe(403);
  const workspace = await (
    await request.get(`${base}/${source.id}/signals/`)
  ).json();
  expect(workspace.signals[0].signal.version).toBe(1);
});

test("reviews a report, previews a stale move, then transfers with its history on mobile", async ({
  page,
  request,
}) => {
  const { source, target } = await seed(request);
  await page.goto(`/companies/${source.id}/`);
  await page.getByRole("button", { name: /^Signals/ }).click();
  await page
    .getByRole("button", { name: "Report signal", exact: true })
    .click();
  await page
    .getByLabel("Report reason", { exact: true })
    .fill("TEST Announcement belongs to a namesake company");
  await page
    .getByRole("button", { name: "Submit report", exact: true })
    .click();
  await expect(page.getByText(/Report recorded for review/)).toBeVisible();
  await page
    .getByRole("button", { name: "Reports and transfers", exact: true })
    .click();
  await expect(
    page.getByText("TEST Announcement belongs to a namesake company", {
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Review report", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Decision reason", exact: true })
    .fill("TEST Association still needs correction");
  await page
    .getByRole("button", { name: "Save report decision", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("before resolving");
  await expect(
    page.getByRole("textbox", { name: "Decision reason", exact: true }),
  ).toHaveValue("TEST Association still needs correction");
  await page
    .getByRole("button", { name: "Reload reviews", exact: true })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Decision reason", exact: true }),
  ).toHaveValue("TEST Association still needs correction");
  await page
    .getByRole("button", { name: "Signal timeline", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Change company", exact: true })
    .click();
  await page
    .getByLabel("Find destination company", { exact: true })
    .fill("TEST Correct company");
  await page
    .getByRole("button", { name: "Search companies", exact: true })
    .click();
  await page
    .getByRole("combobox", { name: "Destination company", exact: true })
    .selectOption(target.id);
  await page
    .getByRole("button", { name: "Preview transfer", exact: true })
    .click();
  await expect(
    page.getByText(/financing round moves to the destination/),
  ).toBeVisible();
  await page
    .getByRole("textbox", { name: "Company change reason", exact: true })
    .fill("TEST Reviewed source and corrected company association");
  await request.post("/test/concurrent-save", {
    data: { companyId: target.id },
  });
  await page
    .getByRole("button", { name: "Confirm company change", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Confirm company change", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("textbox", { name: "Company change reason", exact: true }),
  ).toHaveValue("TEST Reviewed source and corrected company association");
  await page
    .getByRole("button", { name: "Load new preview", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Confirm company change", exact: true }),
  ).toBeEnabled();
  let committed = false;
  await page.route("**/reassociation/", async (route) => {
    if (committed) {
      await route.continue();
      return;
    }
    expect((await route.fetch()).status()).toBe(200);
    committed = true;
    await route.abort("failed");
  });
  await page
    .getByRole("button", { name: "Confirm company change", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    "connection was interrupted",
  );
  await page
    .getByRole("button", { name: "Confirm company change", exact: true })
    .click();
  await expect(
    page.getByRole("link", { name: "Open destination company", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Reports and transfers", exact: true })
    .click();
  await expect(
    page.getByText("TEST Reviewed source and corrected company association", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Decision reason", exact: true }),
  ).toHaveValue("TEST Association still needs correction");
  await page
    .getByRole("textbox", { name: "Decision reason", exact: true })
    .fill("TEST Corrected association verified");
  await page
    .getByRole("button", { name: "Save report decision", exact: true })
    .click();
  await expect(
    page.getByText("incorrect company · resolved", { exact: true }),
  ).toBeVisible();
  await mkdir(".impeccable/review", { recursive: true });
  await page.screenshot({
    path: ".impeccable/review/signal-reviews-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: ".impeccable/review/signal-reviews-mobile.png",
    fullPage: true,
  });
  await page
    .getByRole("link", { name: "Open destination company", exact: true })
    .click();
  await page.getByRole("button", { name: /^Signals/ }).click();
  await page.getByText("Revision history (2)", { exact: true }).click();
  await expect(
    page.getByText("Reason: Initial manual signal", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Financing history", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "TEST Reviewed seed round",
      exact: true,
    }),
  ).toBeVisible();
});

test("stale report recovery preserves the reason and viewers can inspect the queue", async ({
  page,
  request,
  context,
}) => {
  const { source, detail } = await seed(request);
  await page.goto(`/companies/${source.id}/`);
  await page.getByRole("button", { name: /^Signals/ }).click();
  await page
    .getByRole("button", { name: "Report signal", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Report reason", exact: true })
    .fill("TEST Check this announcement against updated evidence");
  const correction = await post(
    request,
    `${source.id}/signals/${detail.signal.id}/corrections/`,
    {
      expectedCompanyVersion: 2,
      expectedSignalVersion: 1,
      reason: "TEST Concurrent correction",
      payload: {
        ...detail.revisions[0].payload,
        summary: "TEST Another analyst clarified the announcement",
      },
    },
  );
  expect(correction.status()).toBe(200);
  await page
    .getByRole("button", { name: "Submit report", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Load latest report revision",
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Load latest report revision", exact: true })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Report reason", exact: true }),
  ).toHaveValue("TEST Check this announcement against updated evidence");
  await page
    .getByRole("button", { name: "Submit report", exact: true })
    .click();
  await expect(page.getByText(/Report recorded for review/)).toBeVisible();
  await request.get("/test/viewer");
  await context.addCookies([
    { name: "TEST_viewer", value: "1", domain: "127.0.0.1", path: "/" },
  ]);
  await page.reload();
  await page.getByRole("button", { name: /^Signals/ }).click();
  await expect(
    page.getByRole("button", { name: "Report signal", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Change company", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Reports and transfers", exact: true })
    .click();
  await expect(
    page.getByText("TEST Check this announcement against updated evidence", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Review report", exact: true }),
  ).toHaveCount(0);
});
