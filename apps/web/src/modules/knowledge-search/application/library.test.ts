import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { KnowledgeIndex } from "../domain/processing";
import {
  type Actor,
  canRead,
  KnowledgeError,
  type SourceDetail,
  type SourceRepository,
} from "../domain/source";
import { createKnowledgeLibrary } from "./library";

const owner = { firmId: "firm-a", userId: "owner" };
const colleague = { firmId: "firm-a", userId: "colleague" };
const outsider = { firmId: "firm-b", userId: "owner" };
const id = "60a76890-e2ae-4402-abcd-f8d64d8c0001";
const note = {
  id,
  title: "Research",
  visibility: "private" as const,
  body: "Original text",
};
const document = {
  id,
  title: "Research",
  visibility: "firm" as const,
  filename: "memo.txt",
  mediaType: "text/plain",
  bytes: new TextEncoder().encode("memo"),
};

function setup(withIndex = true) {
  const records = new Map<string, SourceDetail>();
  const copy = (value: SourceDetail) => structuredClone(value);
  const readable = (actor: Actor, key: string) => {
    const value = records.get(key);
    return value && canRead(actor, value) ? copy(value) : null;
  };
  const repository: SourceRepository = {
    list: async (actor) =>
      [...records.values()]
        .filter((source) => canRead(actor, source))
        .map(copy),
    get: vi.fn(async (actor, key) => readable(actor, key)),
    getForDeletion: async (actor, key) => {
      const value = records.get(key);
      return value?.firmId === actor.firmId && value.createdBy === actor.userId
        ? copy(value)
        : null;
    },
    create: vi.fn(async (source, revision) => {
      const existing = records.get(source.id);
      if (existing) {
        if (
          existing.firmId !== source.firmId ||
          existing.createdBy !== source.createdBy ||
          existing.createFingerprint !== source.createFingerprint ||
          existing.deletedAt
        )
          throw new KnowledgeError(409, "Conflict");
        return copy(existing);
      }
      const value = { ...source, revisions: [revision] };
      records.set(source.id, copy(value));
      return copy(value);
    }),
    update: async (actor, key, expectedVersion, update) => {
      const value = records.get(key);
      if (!value || !canRead(actor, value) || value.createdBy !== actor.userId)
        throw new KnowledgeError(404, "Not found");
      if (value.version !== expectedVersion)
        throw new KnowledgeError(409, "Conflict");
      Object.assign(value, {
        title: update.title,
        visibility: update.visibility,
        version: expectedVersion + 1,
      });
      value.revisions.push(update.revision);
      return copy(value);
    },
    delete: async (actor, key, expectedVersion) => {
      const value = records.get(key);
      if (
        !value ||
        value.firmId !== actor.firmId ||
        value.createdBy !== actor.userId
      )
        throw new KnowledgeError(404, "Not found");
      if (value.version !== expectedVersion)
        throw new KnowledgeError(409, "Conflict");
      value.deletedAt ??= new Date();
    },
    purgeContent: vi.fn(async (_actor, key) => {
      const value = records.get(key);
      if (value) value.revisions = [];
    }),
  };
  const objects = new Map<string, Uint8Array>();
  const blobs = {
    put: vi.fn(async (key: string, bytes: Uint8Array) => {
      objects.set(key, bytes);
    }),
    get: vi.fn(async (key: string) => {
      const bytes = objects.get(key);
      if (!bytes) throw new Error("Missing blob");
      return bytes;
    }),
    remove: vi.fn(async (key: string) => {
      objects.delete(key);
    }),
  };
  const index: KnowledgeIndex = {
    isClean: vi.fn(async () => true),
    search: vi.fn(async () => []),
    passage: vi.fn(async () => null),
    retry: vi.fn(async () => {}),
  };
  let serial = 0;
  const library = createKnowledgeLibrary({
    repository,
    blobs,
    index: withIndex ? index : undefined,
    hash: (value) => createHash("sha256").update(value).digest("hex"),
    newId: () => `blob-${++serial}`,
    now: () => new Date("2026-10-24T00:00:00Z"),
  });
  return { library, repository, blobs, records, objects, index };
}

describe("source library", () => {
  it("preserves every note body and detects stale edits", async () => {
    const { library } = setup();
    await library.createNote(owner, note);
    await library.edit(owner, id, {
      expectedVersion: 1,
      title: "Renamed",
      visibility: "firm",
    });
    const updated = await library.edit(owner, id, {
      expectedVersion: 2,
      title: "Renamed",
      visibility: "firm",
      body: "Revised text",
    });
    expect(updated.revisions.map((revision) => revision.body)).toEqual([
      "Original text",
      "Original text",
      "Revised text",
    ]);
    await expect(
      library.edit(owner, id, {
        expectedVersion: 1,
        title: "Stale",
        visibility: "private",
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("hides private and cross-firm sources and permits only owners to edit or delete", async () => {
    const { library, blobs } = setup();
    await library.createNote(owner, note);
    for (const actor of [colleague, outsider]) {
      expect(await library.list(actor)).toEqual([]);
      await expect(library.get(actor, id)).rejects.toMatchObject({
        status: 404,
      });
      await expect(library.download(actor, id)).rejects.toMatchObject({
        status: 404,
      });
    }
    await library.edit(owner, id, {
      expectedVersion: 1,
      title: note.title,
      visibility: "firm",
    });
    expect(await library.get(colleague, id)).toMatchObject({ id });
    await expect(
      library.edit(colleague, id, {
        expectedVersion: 2,
        title: "Hijacked",
        visibility: "firm",
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(library.remove(colleague, id, 2)).rejects.toMatchObject({
      status: 404,
    });
    expect(blobs.get).not.toHaveBeenCalled();
  });

  it("rechecks access after blob I/O before returning an original", async () => {
    const { library, blobs, records } = setup();
    await library.upload(owner, document);
    blobs.get.mockImplementationOnce(async () => {
      const source = records.get(id);
      if (!source) throw new Error("Missing source fixture");
      source.visibility = "private";
      return document.bytes;
    });
    await expect(library.download(colleague, id)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("hides deleted documents before storage cleanup and supports retry after storage failure", async () => {
    const { library, blobs, repository, objects } = setup();
    await library.upload(owner, document);
    blobs.remove.mockImplementationOnce(async () => {
      expect(await library.list(owner)).toEqual([]);
      await expect(library.download(owner, id)).rejects.toMatchObject({
        status: 404,
      });
      throw new Error("Storage unavailable");
    });
    await expect(library.remove(owner, id, 1)).rejects.toThrow(
      "Storage unavailable",
    );
    expect(repository.purgeContent).not.toHaveBeenCalled();
    expect(objects.size).toBe(1);
    await library.remove(owner, id, 1);
    expect(objects.size).toBe(0);
    expect(repository.purgeContent).toHaveBeenCalledOnce();
  });

  it("cleans staged uploads on database failure and idempotent replay", async () => {
    const { library, repository, objects, blobs } = setup();
    vi.mocked(repository.create).mockRejectedValueOnce(
      new Error("Database unavailable"),
    );
    await expect(library.upload(owner, document)).rejects.toThrow(
      "Database unavailable",
    );
    expect(objects.size).toBe(0);
    const original = await library.upload(owner, document);
    const replay = await library.upload(owner, document);
    expect(replay).toEqual(original);
    expect(objects.size).toBe(1);
    expect(blobs.remove).toHaveBeenCalledWith("blob-3");
    await expect(
      library.upload(owner, { ...document, title: "Different request" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(objects.size).toBe(1);
  });

  it.each([false, true])(
    "quarantines originals when scan clearance is unavailable (index %s)",
    async (withIndex) => {
      const { library, index, blobs } = setup(withIndex);
      await library.upload(owner, document);
      vi.mocked(index.isClean).mockResolvedValue(false);
      await expect(library.download(owner, id)).rejects.toMatchObject({
        status: 409,
      });
      expect(blobs.get).not.toHaveBeenCalled();
    },
  );

  it("rechecks scan clearance after reading storage and does not release a revoked original", async () => {
    const { library, index, blobs } = setup();
    await library.upload(owner, document);
    vi.mocked(index.isClean)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    await expect(library.download(owner, id)).rejects.toMatchObject({
      status: 409,
    });
    expect(blobs.get).toHaveBeenCalledOnce();
    expect(index.isClean).toHaveBeenNthCalledWith(1, owner, id, 1);
    expect(index.isClean).toHaveBeenNthCalledWith(2, owner, id, 1);
  });
});
