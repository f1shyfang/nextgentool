import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { type APIRequestContext, expect, test } from "@playwright/test";

const origin = { Origin: "http://127.0.0.1:4327" };
const api = "/api/company-intelligence/";
async function post(
  request: APIRequestContext,
  path: string,
  body: Record<string, unknown>,
  withId = true,
) {
  return request.post(`${api}${path}`, {
    headers: origin,
    data: { ...(withId ? { requestId: randomUUID() } : {}), ...body },
  });
}
async function seed(request: APIRequestContext) {
  const source = await (
    await post(request, "companies/", {
      name: "TEST Alias Research",
      domain: "alias.example.com",
    })
  ).json();
  const survivor = await (
    await post(request, "companies/", {
      name: "TEST Canonical Research",
      domain: "canonical.example.com",
    })
  ).json();
  let sourcePin = "";
  for (const [company, value] of [
    [source, "TEST Source business description"],
    [survivor, "TEST Survivor business description"],
  ] as const) {
    const added = await post(request, `companies/${company.id}/assertions/`, {
      expectedVersion: 1,
      field: "description",
      value,
      sourceTitle: "TEST Company website",
      sourceUrl: "https://example.com/evidence",
      observedAt: "2026-01-01T00:00:00.000Z",
      claimKind: "reported",
    });
    expect(added.status()).toBe(201);
    const profile = await added.json();
    const pinned = await post(request, `companies/${company.id}/overrides/`, {
      expectedVersion: 2,
      field: "description",
      assertionId: profile.assertions[0].id,
      reason: "TEST Reviewed company evidence",
    });
    expect(pinned.status()).toBe(201);
    if (company.id === source.id)
      sourcePin = (await pinned.json()).overrides.find(
        (pin: { active: boolean }) => pin.active,
      ).id;
    const signal = await post(request, `companies/${company.id}/signals/`, {
      expectedCompanyVersion: 3,
      payload: {
        title: "TEST Seed announcement",
        category: "financing",
        summary: "TEST Original sourced announcement",
        eventDate: { precision: "month", value: "2026-01" },
        sources: [
          {
            title: "TEST Announcement",
            url: "https://example.com/announcement",
            publishedOn: null,
            observedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        status: "unreviewed",
        financing: {
          roundType: "seed",
          amount: "2500000.1234",
          currency: "EUR",
          investors: ["TEST Capital"],
          valuation: null,
          valuationKind: null,
        },
      },
    });
    expect(signal.status()).toBe(201);
  }
  const workspace = await (
    await request.get(`${api}companies/${source.id}/signals/`)
  ).json();
  const report = await post(
    request,
    `companies/${source.id}/signals/${workspace.signals[0].signal.id}/reports/`,
    {
      expectedSignalVersion: 1,
      kind: "unreliable",
      reason: "TEST Verify this announcement",
    },
  );
  expect(report.status()).toBe(201);
  return { source, survivor, sourcePin };
}
test.beforeEach(async ({ request }) => {
  await request.post("/test/reset");
});

test("admin previews conflicts, recovers stale state and retries a committed merge without losing evidence", async ({
  page,
  request,
  context,
}) => {
  const { source, survivor, sourcePin } = await seed(request);
  await request.get("/test/admin");
  await context.addCookies([
    { name: "TEST_admin", value: "1", domain: "127.0.0.1", path: "/" },
  ]);
  await page.goto(`/companies/${source.id}/`);
  await page
    .getByRole("button", { name: "Merge company", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Find surviving company", exact: true })
    .fill(survivor.name);
  await page
    .getByRole("button", { name: "Search companies", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Keep this company", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Preview company merge", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Review merge effects", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Confirm company merge", exact: true }),
  ).toBeDisabled();
  await page
    .getByRole("combobox", {
      name: "Pin decision for Description",
      exact: true,
    })
    .selectOption(sourcePin);
  await page
    .getByRole("textbox", {
      name: "Reason for keeping matching signals separate",
      exact: true,
    })
    .fill("TEST Preserve both source reports pending duplicate review");
  await page
    .getByRole("textbox", { name: "Company merge reason", exact: true })
    .fill("TEST Confirmed two profiles describe the same company");
  await page
    .getByRole("button", { name: "Close company merge", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Merge company", exact: true })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Company merge reason", exact: true }),
  ).toHaveValue("TEST Confirmed two profiles describe the same company");
  await request.post("/test/concurrent-save", {
    data: { companyId: survivor.id },
  });
  await page
    .getByRole("button", { name: "Confirm company merge", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Confirm company merge", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("textbox", { name: "Company merge reason", exact: true }),
  ).toHaveValue("TEST Confirmed two profiles describe the same company");
  await page
    .getByRole("button", { name: "Load fresh merge preview", exact: true })
    .click();
  await page
    .getByRole("combobox", {
      name: "Pin decision for Description",
      exact: true,
    })
    .selectOption(sourcePin);
  await mkdir(".impeccable/review", { recursive: true });
  await page.screenshot({
    path: ".impeccable/review/company-merge-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: ".impeccable/review/company-merge-mobile.png",
    fullPage: true,
  });
  let committed = false;
  await page.route("**/company-merges/", async (route) => {
    if (committed) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    committed = true;
    await route.abort("failed");
  });
  await page
    .getByRole("button", { name: "Confirm company merge", exact: true })
    .click();
  await expect(
    page.getByRole("alert").filter({ hasText: "connection was interrupted" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Confirm company merge", exact: true })
    .click();
  await page
    .getByRole("link", { name: "Open surviving company", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: survivor.name, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("TEST Source business description", { exact: true }).first(),
  ).toBeVisible();
  await page.goto(`/companies/${source.id}/`);
  await expect(page).toHaveURL(new RegExp(`/companies/${survivor.id}/$`));
  const profile = await (
    await request.get(`${api}companies/${source.id}/`)
  ).json();
  expect(profile.company.id).toBe(survivor.id);
  expect(profile.assertions).toHaveLength(3);
  expect(
    profile.overrides.filter((pin: { active: boolean }) => pin.active),
  ).toHaveLength(1);
  expect(profile.fields.description.overrideId).toBe(sourcePin);
  const signals = await (
    await request.get(`${api}companies/${survivor.id}/signals/`)
  ).json();
  expect(signals.signals).toHaveLength(2);
  expect(
    signals.signals
      .map((detail: { revisions: unknown[] }) => detail.revisions.length)
      .sort(),
  ).toEqual([1, 2]);
  const financing = await (
    await request.get(`${api}companies/${survivor.id}/financing/`)
  ).json();
  expect(financing.rounds).toHaveLength(2);
  expect(
    financing.rounds.every(
      (round: { amount: string }) => round.amount === "2500000.1234",
    ),
  ).toBe(true);
  const reviews = await (
    await request.get(`${api}companies/${survivor.id}/signal-reviews/`)
  ).json();
  expect(reviews.reports[0].companyId).toBe(source.id);
  expect(reviews.transfers).toHaveLength(1);
});

test("only admins can preview or confirm a company merge", async ({
  page,
  request,
  context,
}) => {
  const { source, survivor } = await seed(request);
  for (const role of ["contributor", "viewer"]) {
    await request.get(`/test/${role}`);
    await context.clearCookies();
    if (role === "viewer")
      await context.addCookies([
        { name: "TEST_viewer", value: "1", domain: "127.0.0.1", path: "/" },
      ]);
    await page.goto(`/companies/${source.id}/`);
    await expect(
      page.getByRole("button", { name: "Merge company", exact: true }),
    ).toHaveCount(0);
    const preview = await post(
      request,
      "company-merges/preview/",
      { sourceCompanyId: source.id, survivorCompanyId: survivor.id },
      false,
    );
    expect(preview.status()).toBe(403);
    expect((await post(request, "company-merges/", {})).status()).toBe(403);
  }
});

test("a report follows a moved signal after its original company is merged", async ({
  page,
  request,
  context,
}) => {
  const { source, survivor, sourcePin } = await seed(request);
  const elsewhere = await (
    await post(request, "companies/", { name: "TEST Signal destination" })
  ).json();
  const signals = await (
    await request.get(`${api}companies/${source.id}/signals/`)
  ).json();
  const signalId = signals.signals[0].signal.id;
  const reassociation = await (
    await post(
      request,
      `companies/${source.id}/signals/${signalId}/reassociation-preview/`,
      { targetCompanyId: elsewhere.id },
      false,
    )
  ).json();
  expect(
    (
      await post(
        request,
        `companies/${source.id}/signals/${signalId}/reassociation/`,
        {
          targetCompanyId: elsewhere.id,
          expectedCompanyVersion: reassociation.sourceCompany.version,
          expectedTargetCompanyVersion: reassociation.targetCompany.version,
          expectedSignalVersion: reassociation.signalVersion,
          reason: "TEST Correct company before registry merge",
        },
      )
    ).status(),
  ).toBe(200);
  await request.get("/test/admin");
  await context.addCookies([
    { name: "TEST_admin", value: "1", domain: "127.0.0.1", path: "/" },
  ]);
  const preview = await (
    await post(
      request,
      "company-merges/preview/",
      { sourceCompanyId: source.id, survivorCompanyId: survivor.id },
      false,
    )
  ).json();
  const merged = await post(request, "company-merges/", {
    sourceCompanyId: source.id,
    survivorCompanyId: survivor.id,
    expectedSourceVersion: preview.source.version,
    expectedSurvivorVersion: preview.survivor.version,
    digest: preview.digest,
    reason: "TEST Registry identity confirmed",
    decisions: [{ field: "description", overrideId: sourcePin }],
  });
  expect(merged.status()).toBe(200);
  await page.goto(`/companies/${survivor.id}/`);
  await page.getByRole("button", { name: /^Signals/ }).click();
  await page
    .getByRole("button", { name: "Reports and transfers", exact: true })
    .click();
  await expect(
    page.getByRole("link", {
      name: "Open TEST Signal destination",
      exact: true,
    }),
  ).toHaveAttribute("href", `/companies/${elsewhere.id}/`);
  await page
    .getByRole("button", { name: "Review report", exact: true })
    .click();
  await page
    .getByRole("textbox", { name: "Decision reason", exact: true })
    .fill("TEST Located moved signal and verified correction");
  await page
    .getByRole("button", { name: "Save report decision", exact: true })
    .click();
  await expect(
    page.getByText("unreliable · resolved", { exact: true }),
  ).toBeVisible();
});
