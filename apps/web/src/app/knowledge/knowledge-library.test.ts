// @vitest-environment jsdom

import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceDto } from "../../modules/knowledge-search/domain/source";
import KnowledgeLibrary from "./knowledge-library";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) =>
    createElement("a", { href }, children),
}));

type Detail = SourceDto & { revisions: NonNullable<SourceDto["revisions"]> };
const sourceUrl = "/api/knowledge/sources";
const fetchMock = vi.fn<typeof fetch>();
function note(overrides: Partial<Detail> = {}): Detail {
  return {
    id: "source-1",
    title: "Research note",
    kind: "note",
    visibility: "private",
    status: "saved",
    version: 1,
    createdAt: "2026-10-24T01:00:00.000Z",
    updatedAt: "2026-10-24T01:00:00.000Z",
    canEdit: true,
    processing: {
      state: "ready",
      scanState: "not_required",
      indexedVersion: 1,
      error: null,
      attempts: 1,
    },
    revisions: [
      {
        version: 1,
        title: "Research note",
        body: "Original note body",
        filename: null,
        mediaType: null,
        byteSize: null,
        createdAt: "2026-10-24T01:00:00.000Z",
      },
    ],
    ...overrides,
  };
}
function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
async function mount(source = note()) {
  fetchMock.mockResolvedValueOnce(
    json({ sources: [source], developmentMode: true }),
  );
  const user = userEvent.setup();
  render(createElement(KnowledgeLibrary));
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "New note" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  return user;
}
async function open(user: ReturnType<typeof userEvent.setup>, source = note()) {
  fetchMock.mockResolvedValueOnce(json({ source }));
  await user.click(screen.getByRole("button", { name: source.title }));
  await screen.findByRole("heading", { name: source.title, level: 2 });
  return screen.getByRole("region", { name: source.title });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("KnowledgeLibrary interactions", () => {
  it("opens a source from the loaded list and opens the new note composer", async () => {
    const user = await mount();
    const detail = await open(user);
    expect(fetchMock).toHaveBeenLastCalledWith(
      `${sourceUrl}/source-1`,
      undefined,
    );
    expect(
      (within(detail).getByLabelText("Note") as HTMLTextAreaElement).value,
    ).toBe("Original note body");
    await user.click(screen.getByRole("button", { name: "New note" }));
    expect(screen.getByRole("region", { name: "New note" })).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "New note" })).getByLabelText(
        "Title",
      ),
    ).toBeTruthy();
  });

  it("submits keyword search explicitly, opens a passage, and navigates to its indexed source version", async () => {
    const source = note({
      version: 2,
      revisions: [
        ...note().revisions,
        { ...note().revisions[0], version: 2, body: "Current note" },
      ],
    });
    const hit = {
      sourceId: source.id,
      title: source.title,
      kind: "note",
      sourceVersion: 1,
      currentVersion: 2,
      passageId: "passage-1",
      locator: "Section 1",
      excerpt: "Historic revenue excerpt",
    };
    const user = await mount(source);
    await user.type(screen.getByLabelText("Words to search"), "  revenue  ");
    await user.selectOptions(
      screen.getByLabelText("Search source type"),
      "note",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValueOnce(json({ hits: [hit] }));
    await user.click(screen.getByRole("button", { name: "Search content" }));
    await screen.findByText("Historic revenue excerpt");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/knowledge/search/?q=revenue&kind=note",
      undefined,
    );
    fetchMock.mockResolvedValueOnce(
      json({
        passage: { ...hit, text: "Full historic section with revenue." },
      }),
    );
    await user.click(screen.getByRole("button", { name: "Open passage" }));
    expect(
      await screen.findByText("Full historic section with revenue."),
    ).toBeTruthy();
    fetchMock.mockResolvedValueOnce(json({ source }));
    await user.click(
      screen.getByRole("button", { name: "Open source · version 1" }),
    );
    await screen.findByRole("heading", { name: source.title, level: 2 });
    expect(
      (screen.getByLabelText("Version history") as HTMLSelectElement).value,
    ).toBe("1");
    expect(screen.getByText("Original note body")).toBeTruthy();
  });

  it("recovers a stale passage with an explanation and allows searching again", async () => {
    const hit = {
      sourceId: "source-1",
      title: "Research note",
      kind: "note",
      sourceVersion: 1,
      currentVersion: 1,
      passageId: "gone",
      locator: "Section 1",
      excerpt: "Old snippet",
    };
    const user = await mount();
    await user.type(screen.getByLabelText("Words to search"), "revenue");
    fetchMock.mockResolvedValueOnce(json({ hits: [hit] }));
    await user.click(screen.getByRole("button", { name: "Search content" }));
    await screen.findByText("Old snippet");
    fetchMock.mockResolvedValueOnce(json({ error: "Not found" }, 404));
    await user.click(screen.getByRole("button", { name: "Open passage" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "This passage is no longer available. Search again to refresh your results.",
    );
    fetchMock.mockResolvedValueOnce(json({ hits: [] }));
    await user.click(screen.getByRole("button", { name: "Search content" }));
    expect(await screen.findByText(/No passages match/)).toBeTruthy();
  });

  it("retries failed processing and displays the queued state", async () => {
    const source = note({
      processing: {
        state: "failed",
        scanState: "not_required",
        indexedVersion: null,
        attempts: 1,
        error: "Text extraction failed.",
      },
    });
    const user = await mount(source);
    const detail = await open(user, source);
    fetchMock.mockResolvedValueOnce(
      json({
        source: {
          ...source,
          processing: { ...source.processing, state: "queued", error: null },
        },
      }),
    );
    await user.click(
      within(detail).getByRole("button", { name: "Retry processing" }),
    );
    await waitFor(() =>
      expect(
        within(detail).queryByRole("button", { name: "Retry processing" }),
      ).toBeNull(),
    );
    expect(fetchMock).toHaveBeenLastCalledWith(
      `${sourceUrl}/source-1/retry/`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ expectedVersion: 1 }),
      }),
    );
    expect(within(detail).getByText(/Queued · Created/)).toBeTruthy();
  });

  it("refreshes processing status without overwriting an unsaved note draft", async () => {
    const source = note({
      processing: {
        state: "queued",
        scanState: "not_required",
        indexedVersion: null,
        attempts: 0,
        error: null,
      },
    });
    const user = await mount(source);
    const detail = await open(user, source);
    const input = within(detail).getByLabelText("Note") as HTMLTextAreaElement;
    await user.clear(input);
    await user.type(input, "My unsaved draft");
    const ready = note();
    fetchMock
      .mockResolvedValueOnce(json({ sources: [ready], developmentMode: true }))
      .mockResolvedValueOnce(json({ source: ready }));
    await user.click(
      screen.getByRole("button", { name: "Refresh processing status" }),
    );
    await screen.findByText("Processing status refreshed.");
    expect(input.value).toBe("My unsaved draft");
    expect(within(detail).getByText(/Searchable · Created/)).toBeTruthy();
  });

  it("withholds document downloads until a clean scan, including when extraction fails", async () => {
    const source = note({
      kind: "document",
      status: "uploaded",
      processing: {
        state: "queued",
        scanState: "pending",
        indexedVersion: null,
        attempts: 0,
        error: null,
      },
      revisions: [
        {
          ...note().revisions[0],
          body: null,
          filename: "research.pdf",
          mediaType: "application/pdf",
          byteSize: 15,
        },
      ],
    });
    const user = await mount(source);
    const detail = await open(user, source);
    expect(
      within(detail).queryByRole("link", { name: /Download original/ }),
    ).toBeNull();
    expect(within(detail).getByText(/Download unavailable until/)).toBeTruthy();
    const failed = {
      ...source,
      processing: {
        ...source.processing,
        state: "failed",
        scanState: "clean",
        error: "No extractable text was found.",
      },
    };
    fetchMock
      .mockResolvedValueOnce(json({ sources: [failed], developmentMode: true }))
      .mockResolvedValueOnce(json({ source: failed }));
    await user.click(
      screen.getByRole("button", { name: "Refresh processing status" }),
    );
    const download = await within(detail).findByRole("link", {
      name: "Download original · version 1",
    });
    expect(download.getAttribute("href")).toBe(
      `${sourceUrl}/source-1/download?version=1`,
    );
  });
});
