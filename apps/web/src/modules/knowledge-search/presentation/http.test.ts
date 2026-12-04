import { describe, expect, it, vi } from "vitest";
import type { KnowledgeLibrary } from "../application/library";
import { KnowledgeError, type SourceDetail } from "../domain/source";
import { MAX_UPLOAD_BYTES } from "../infrastructure/validate-document";
import { createKnowledgeHandlers } from "./http";

const base = "https://app.example.test";
const id = "60a76890-e2ae-4402-abcd-f8d64d8c0001";
const actor = { firmId: "firm-a", userId: "owner" };
const note = {
  id,
  kind: "note",
  title: "Research",
  visibility: "private",
  body: "A useful note",
};
const source: SourceDetail = {
  id,
  firmId: actor.firmId,
  createdBy: actor.userId,
  kind: "note",
  title: note.title,
  visibility: "private",
  status: "saved",
  version: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
  createFingerprint: "secret-fingerprint",
  revisions: [
    {
      version: 1,
      title: note.title,
      body: note.body,
      filename: null,
      mediaType: null,
      byteSize: null,
      blobKey: null,
      contentHash: "secret-hash",
      createdAt: new Date(),
      createdBy: actor.userId,
    },
  ],
};
function setup() {
  const library: KnowledgeLibrary = {
    list: vi.fn(async () => [source]),
    search: vi.fn(async () => []),
    passage: vi.fn(),
    retry: vi.fn(async () => source),
    get: vi.fn(async () => source),
    createNote: vi.fn(async () => source),
    upload: vi.fn(async () => source),
    edit: vi.fn(async () => source),
    remove: vi.fn(async () => {}),
    download: vi.fn(async () => ({
      bytes: new Uint8Array([1, 2, 3]),
      filename: 'memo "special".txt',
    })),
  };
  const context = vi.fn(async () => ({
    actor,
    library,
    developmentMode: false,
  }));
  const logError = vi.fn();
  return {
    library,
    context,
    logError,
    handlers: createKnowledgeHandlers({ context, logError }),
  };
}
function json(
  value: unknown,
  method = "POST",
  headers: Record<string, string> = {},
) {
  return new Request(`${base}/api/knowledge/sources`, {
    method,
    headers: { origin: base, "content-type": "application/json", ...headers },
    body: JSON.stringify(value),
  });
}
function multipart(
  filename: string,
  bytes: Uint8Array,
  extra?: [string, string],
) {
  const form = new FormData();
  form.append("id", id);
  form.append("title", "Document");
  form.append("visibility", "private");
  form.append(
    "file",
    new File([new Uint8Array(bytes)], filename, { type: "text/plain" }),
  );
  if (extra) form.append(...extra);
  return new Request(`${base}/api/knowledge/sources`, {
    method: "POST",
    headers: { origin: base },
    body: form,
  });
}

describe("knowledge HTTP boundaries", () => {
  it("resolves authentication before reading or validating request bodies", async () => {
    const { handlers, context, library } = setup();
    context.mockRejectedValueOnce(new KnowledgeError(401, "Sign in."));
    const request = new Request(`${base}/api/knowledge/sources`, {
      method: "POST",
      body: "invalid json",
    });
    const response = await handlers.create(request);
    expect(response.status).toBe(401);
    expect(request.bodyUsed).toBe(false);
    expect(library.createNote).not.toHaveBeenCalled();
  });

  it.each([undefined, "https://evil.example", "null"])(
    "requires same-origin mutations (origin %s)",
    async (origin) => {
      const { handlers, library } = setup();
      const request = json(note);
      if (origin === undefined) request.headers.delete("origin");
      else request.headers.set("origin", origin);
      expect((await handlers.create(request)).status).toBe(403);
      expect(library.createNote).not.toHaveBeenCalled();
    },
  );

  it("rejects cross-site metadata even with matching Origin", async () => {
    const { handlers } = setup();
    expect(
      (
        await handlers.create(
          json(note, "POST", { "sec-fetch-site": "cross-site" }),
        )
      ).status,
    ).toBe(403);
  });

  it("bounds streamed JSON without relying on Content-Length and cancels excess input", async () => {
    const { handlers, library } = setup();
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(512 * 1024 + 1));
      },
      cancel,
    });
    const request = new Request(`${base}/api/knowledge/sources`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
    expect((await handlers.create(request)).status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
    expect(library.createNote).not.toHaveBeenCalled();
  });

  it("bounds streamed multipart before form parsing", async () => {
    const { handlers, library } = setup();
    const request = new Request(`${base}/api/knowledge/sources`, {
      method: "POST",
      headers: {
        origin: base,
        "content-type": "multipart/form-data; boundary=test",
      },
      body: new Uint8Array(MAX_UPLOAD_BYTES + 64 * 1024 + 1),
    });
    expect((await handlers.create(request)).status).toBe(413);
    expect(library.upload).not.toHaveBeenCalled();
  });

  it.each([
    { ...note, firmId: "other-firm" },
    { ...note, unknown: true },
    { ...note, body: "  \n " },
    { ...note, body: "x".repeat(100001) },
  ])(
    "rejects invalid note input before invoking application",
    async (input) => {
      const { handlers, library } = setup();
      expect((await handlers.create(json(input))).status).toBe(400);
      expect(library.createNote).not.toHaveBeenCalled();
    },
  );

  it("accepts real multipart text and ignores browser MIME claims in favor of validated content", async () => {
    const { handlers, library } = setup();
    expect(
      (
        await handlers.create(
          multipart("memo.md", new TextEncoder().encode("# Memo")),
        )
      ).status,
    ).toBe(201);
    expect(library.upload).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({
        id,
        filename: "memo.md",
        mediaType: "text/markdown",
      }),
    );
  });

  it.each([
    ["firmId", "other-firm"],
    ["title", "Duplicate"],
  ] as [string, string][])(
    "rejects extra or duplicate multipart field %s",
    async (key, value) => {
      const { handlers, library } = setup();
      expect(
        (
          await handlers.create(
            multipart("memo.txt", new TextEncoder().encode("memo"), [
              key,
              value,
            ]),
          )
        ).status,
      ).toBe(400);
      expect(library.upload).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["memo.docx", new Uint8Array([0x50, 0x4b, 3, 4])],
    ["memo.txt", new Uint8Array([0, 1, 2])],
  ] as [string, Uint8Array][])(
    "rejects spoofed content in %s",
    async (name, bytes) => {
      const { handlers, library } = setup();
      expect((await handlers.create(multipart(name, bytes))).status).toBe(415);
      expect(library.upload).not.toHaveBeenCalled();
    },
  );

  it("rejects invalid source IDs and malformed revision selectors before application access", async () => {
    const { handlers, library } = setup();
    expect(
      (
        await handlers.detail(
          new Request(`${base}/api/knowledge/sources/bad`),
          "bad",
        )
      ).status,
    ).toBe(400);
    for (const version of ["0", "-1", "1.5", "nope", "2147483648"]) {
      expect(
        (
          await handlers.download(
            new Request(
              `${base}/api/knowledge/sources/${id}/original?version=${version}`,
            ),
            id,
          )
        ).status,
      ).toBe(400);
    }
    expect(library.get).not.toHaveBeenCalled();
    expect(library.download).not.toHaveBeenCalled();
  });

  it("maps conflicts and redacts unexpected storage/database errors", async () => {
    const { handlers, library, logError } = setup();
    vi.mocked(library.edit).mockRejectedValueOnce(
      new KnowledgeError(409, "Reload the latest version."),
    );
    const edit = { expectedVersion: 1, title: "Changed", visibility: "firm" };
    const conflict = await handlers.edit(json(edit, "PATCH"), id);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: "Reload the latest version.",
    });
    vi.mocked(library.edit).mockRejectedValueOnce(
      new Error("postgres secret connection string"),
    );
    const failure = await handlers.edit(json(edit, "PATCH"), id);
    expect(failure.status).toBe(503);
    expect(await failure.text()).not.toContain("postgres");
    expect(logError).toHaveBeenCalledOnce();
  });

  it("returns attachment-only downloads with private caching and encoded names", async () => {
    const { handlers } = setup();
    const response = await handlers.download(
      new Request(`${base}/api/knowledge/sources/${id}/original?version=1`),
      id,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    );
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename=\"document\"; filename*=UTF-8''memo%20%22special%22.txt",
    );
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it("omits storage keys, hashes and tenant identifiers from source DTOs", async () => {
    const { handlers } = setup();
    const response = await handlers.detail(
      new Request(`${base}/api/knowledge/sources/${id}`),
      id,
    );
    const body = await response.json();
    expect(body.source).not.toHaveProperty("firmId");
    expect(body.source).not.toHaveProperty("createFingerprint");
    expect(body.source.revisions[0]).not.toHaveProperty("contentHash");
    expect(body.source.revisions[0]).not.toHaveProperty("blobKey");
  });

  it.each(["", " ", "x".repeat(301)])(
    "rejects invalid search queries before index access",
    async (query) => {
      const { handlers, library } = setup();
      const response = await handlers.search(
        new Request(
          `${base}/api/knowledge/search?q=${encodeURIComponent(query)}`,
        ),
      );
      expect(response.status).toBe(400);
      expect(library.search).not.toHaveBeenCalled();
    },
  );

  it("validates search kind and passes only the authenticated actor to search", async () => {
    const { handlers, library } = setup();
    expect(
      (
        await handlers.search(
          new Request(`${base}/api/knowledge/search?q=memo&kind=folder`),
        )
      ).status,
    ).toBe(400);
    expect(library.search).not.toHaveBeenCalled();
    const injected = await handlers.search(
      new Request(
        `${base}/api/knowledge/search?q=memo&firmId=attacker&userId=attacker`,
      ),
    );
    expect(injected.status).toBe(400);
    expect(library.search).not.toHaveBeenCalled();
    const response = await handlers.search(
      new Request(`${base}/api/knowledge/search?q=%20memo%20&kind=document`),
    );
    expect(response.status).toBe(200);
    expect(library.search).toHaveBeenCalledWith(actor, "memo", "document");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each([
    {},
    { expectedVersion: 0 },
    { expectedVersion: 1.5 },
    { expectedVersion: 2147483648 },
    { expectedVersion: 1, firmId: "attacker" },
    { expectedVersion: 1, userId: "attacker" },
    { expectedVersion: 1, force: true },
  ])("strictly validates retry requests", async (input) => {
    const { handlers, library } = setup();
    expect((await handlers.retry(json(input), id)).status).toBe(400);
    expect(library.retry).not.toHaveBeenCalled();
  });

  it("requires same-origin retry and forwards the current revision selector", async () => {
    const { handlers, library } = setup();
    const rejected = json({ expectedVersion: 1 });
    rejected.headers.delete("origin");
    expect((await handlers.retry(rejected, id)).status).toBe(403);
    expect(library.retry).not.toHaveBeenCalled();
    expect(
      (await handlers.retry(json({ expectedVersion: 3 }), id)).status,
    ).toBe(200);
    expect(library.retry).toHaveBeenCalledWith(actor, id, 3);
  });

  it("returns retry version conflicts without exposing internal errors", async () => {
    const { handlers, library } = setup();
    vi.mocked(library.retry).mockRejectedValue(
      new KnowledgeError(409, "Reload the latest version."),
    );
    const response = await handlers.retry(json({ expectedVersion: 1 }), id);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Reload the latest version.",
    });
  });

  it("validates source and passage IDs before loading passage content", async () => {
    const { handlers, library } = setup();
    const request = new Request(
      `${base}/api/knowledge/sources/${id}/passages/bad`,
    );
    expect((await handlers.passage(request, "bad", id)).status).toBe(400);
    expect((await handlers.passage(request, id, "bad")).status).toBe(400);
    expect(library.passage).not.toHaveBeenCalled();
  });

  it("returns a safe missing-passage response for inaccessible or stale results", async () => {
    const { handlers, library } = setup();
    vi.mocked(library.passage).mockRejectedValue(
      new KnowledgeError(
        404,
        "Passage not found. Search again for current results.",
      ),
    );
    const response = await handlers.passage(
      new Request(
        `${base}/api/knowledge/sources/${id}/passages/${id}?firmId=attacker`,
      ),
      id,
      id,
    );
    expect(response.status).toBe(404);
    expect(library.passage).toHaveBeenCalledWith(actor, id, id);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      error: "Passage not found. Search again for current results.",
    });
  });
});
