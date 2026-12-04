import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { type APIRequestContext, expect, test } from "@playwright/test";

const api = "/api/company-intelligence/";
const origin = { Origin: "http://127.0.0.1:4327" };
async function post(
  request: APIRequestContext,
  path: string,
  data: Record<string, unknown>,
) {
  return request.post(`${api}${path}`, {
    headers: origin,
    data: { requestId: randomUUID(), ...data },
  });
}
async function seed(request: APIRequestContext) {
  const response = await post(request, "companies/", {
    name: "TEST Durable Intelligence",
  });
  expect(response.status()).toBe(201);
  return response.json();
}
test.beforeEach(async ({ request }) => {
  await request.post("/test/reset");
  await request.get("/test/admin");
});

test("fixture refresh survives lost response, publishes once and does not duplicate completed pages", async ({
  page,
  request,
  context,
}) => {
  const company = await seed(request);
  await context.addCookies([
    { name: "TEST_admin", value: "1", domain: "127.0.0.1", path: "/" },
  ]);
  await page.goto(`/companies/${company.id}/`);
  await page.getByRole("button", { name: "Refresh jobs", exact: true }).click();
  await expect(
    page.getByText("No refresh jobs yet.", { exact: true }),
  ).toBeVisible();
  let committed = false;
  await page.route("**/jobs/", async (route) => {
    if (route.request().method() !== "POST" || committed) {
      await route.continue();
      return;
    }
    expect((await route.fetch()).status()).toBe(200);
    committed = true;
    await route.abort("failed");
  });
  await page
    .getByRole("button", { name: "Run fixture refresh", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    "connection was interrupted",
  );
  await page
    .getByRole("button", { name: "Run fixture refresh", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Fixture refresh · queued",
      exact: true,
    }),
  ).toHaveCount(1);
  expect((await request.post("/test/process-jobs")).ok()).toBe(true);
  await page.getByRole("button", { name: "Reload jobs", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: "Fixture refresh · succeeded",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByText(/Saved pages: 2 of 2/)).toBeVisible();
  await expect(page.getByText("Signal added", { exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: "Run fixture refresh", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Fixture refresh · queued",
      exact: true,
    }),
  ).toBeVisible();
  await request.post("/test/process-jobs");
  await page.getByRole("button", { name: "Reload jobs", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: "Fixture refresh · succeeded",
      exact: true,
    }),
  ).toHaveCount(2);
  await expect(page.getByText("Signal added", { exact: true })).toHaveCount(1);
  const profile = await (
    await request.get(`${api}companies/${company.id}/`)
  ).json();
  expect(profile.assertions).toHaveLength(1);
  const signals = await (
    await request.get(`${api}companies/${company.id}/signals/`)
  ).json();
  expect(signals.signals).toHaveLength(1);
  await mkdir(".impeccable/review", { recursive: true });
  await page.screenshot({
    path: ".impeccable/review/company-jobs-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: ".impeccable/review/company-jobs-mobile.png",
    fullPage: true,
  });
  await page.reload();
  await page.getByRole("button", { name: "Refresh jobs", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: "Fixture refresh · succeeded",
      exact: true,
    }),
  ).toHaveCount(2);
});

test("failed refresh replay preserves drafts across tabs, reloads and stale recovery", async ({
  page,
  request,
  context,
}) => {
  const company = await seed(request);
  await context.addCookies([
    { name: "TEST_admin", value: "1", domain: "127.0.0.1", path: "/" },
  ]);
  await post(request, `companies/${company.id}/jobs/`, {});
  await request.post("/test/fail-job");
  await page.goto(`/companies/${company.id}/`);
  await page.getByRole("button", { name: "Refresh jobs", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Replay reason", exact: true })
    .fill("TEST Reviewed failure and approved another attempt");
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await page.getByRole("button", { name: "Refresh jobs", exact: true }).click();
  await page.getByRole("button", { name: "Reload jobs", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "Replay reason", exact: true }),
  ).toHaveValue("TEST Reviewed failure and approved another attempt");
  const workspace = await (
    await request.get(`${api}companies/${company.id}/jobs/`)
  ).json();
  const job = workspace.jobs[0];
  expect(
    (
      await post(request, `companies/${company.id}/jobs/${job.id}/replay/`, {
        expectedVersion: job.version,
        reason: "TEST Concurrent admin replay",
      })
    ).status(),
  ).toBe(200);
  await request.post("/test/fail-job");
  await page
    .getByRole("button", { name: "Replay refresh", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Replay refresh", exact: true }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Reload jobs", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "Replay reason", exact: true }),
  ).toHaveValue("TEST Reviewed failure and approved another attempt");
  await page
    .getByRole("button", { name: "Replay refresh", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Fixture refresh · queued",
      exact: true,
    }),
  ).toBeVisible();
  await request.post("/test/process-jobs");
  await page.getByRole("button", { name: "Reload jobs", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: "Fixture refresh · succeeded",
      exact: true,
    }),
  ).toBeVisible();
});

test("refresh operations and publication history require admin membership", async ({
  page,
  request,
  context,
}) => {
  const company = await seed(request);
  for (const role of ["contributor", "viewer"]) {
    await request.get(`/test/${role}`);
    await context.clearCookies();
    if (role === "viewer")
      await context.addCookies([
        { name: "TEST_viewer", value: "1", domain: "127.0.0.1", path: "/" },
      ]);
    await page.goto(`/companies/${company.id}/`);
    await expect(
      page.getByRole("button", { name: "Refresh jobs", exact: true }),
    ).toHaveCount(0);
    expect(
      (await request.get(`${api}companies/${company.id}/jobs/`)).status(),
    ).toBe(403);
    expect(
      (await post(request, `companies/${company.id}/jobs/`, {})).status(),
    ).toBe(403);
  }
});
