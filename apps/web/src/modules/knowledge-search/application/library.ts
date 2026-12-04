import type { KnowledgeIndex } from "../domain/processing";
import {
  type Actor,
  type BlobStore,
  canEdit,
  canRead,
  KnowledgeError,
  type Source,
  type SourceDetail,
  type SourceRepository,
  type SourceRevision,
  type Visibility,
} from "../domain/source";

export type NewNote = {
  id: string;
  title: string;
  visibility: Visibility;
  body: string;
};
export type NewDocument = {
  id: string;
  title: string;
  visibility: Visibility;
  filename: string;
  mediaType: string;
  bytes: Uint8Array;
};
export type EditSource = {
  expectedVersion: number;
  title: string;
  visibility: Visibility;
  body?: string;
};

export function createKnowledgeLibrary(deps: {
  repository: SourceRepository;
  blobs: BlobStore;
  hash: (value: string | Uint8Array) => string;
  newId: () => string;
  now: () => Date;
  index?: KnowledgeIndex;
}) {
  const { repository, blobs, hash, now } = deps;

  async function get(actor: Actor, id: string): Promise<SourceDetail> {
    const source = await repository.get(actor, id);
    if (!source || !canRead(actor, source))
      throw new KnowledgeError(404, "Source not found.");
    return source;
  }

  function sourceRecord(
    actor: Actor,
    input: NewNote | NewDocument,
    kind: Source["kind"],
    contentHash: string,
  ): Source {
    const time = now();
    return {
      id: input.id,
      firmId: actor.firmId,
      createdBy: actor.userId,
      kind,
      title: input.title,
      visibility: input.visibility,
      status: kind === "note" ? "saved" : "uploaded",
      version: 1,
      createdAt: time,
      updatedAt: time,
      deletedAt: null,
      createFingerprint: hash(
        JSON.stringify({
          kind,
          title: input.title,
          visibility: input.visibility,
          contentHash,
          filename: "filename" in input ? input.filename : null,
        }),
      ),
    };
  }

  async function createNote(actor: Actor, input: NewNote) {
    const source = sourceRecord(actor, input, "note", hash(input.body));
    return repository.create(source, {
      version: 1,
      title: input.title,
      body: input.body,
      filename: null,
      mediaType: null,
      byteSize: null,
      blobKey: null,
      contentHash: hash(input.body),
      createdAt: source.createdAt,
      createdBy: actor.userId,
    });
  }

  async function upload(actor: Actor, input: NewDocument) {
    const contentHash = hash(input.bytes);
    const source = sourceRecord(actor, input, "document", contentHash);
    const key = deps.newId();
    await blobs.put(key, input.bytes);
    let result: SourceDetail;
    try {
      result = await repository.create(source, {
        version: 1,
        title: input.title,
        body: null,
        filename: input.filename,
        mediaType: input.mediaType,
        byteSize: input.bytes.byteLength,
        blobKey: key,
        contentHash,
        createdAt: source.createdAt,
        createdBy: actor.userId,
      });
    } catch (error) {
      await blobs.remove(key);
      throw error;
    }
    // A replay returns the original source, so discard the unused staged object.
    if (!result.revisions.some((revision) => revision.blobKey === key))
      await blobs.remove(key);
    return result;
  }

  async function edit(actor: Actor, id: string, input: EditSource) {
    const source = await get(actor, id);
    if (!canEdit(actor, source))
      throw new KnowledgeError(404, "Source not found.");
    if (source.version !== input.expectedVersion)
      throw new KnowledgeError(
        409,
        "This source changed. Reload the latest version before saving.",
      );
    if (source.kind === "document" && input.body !== undefined)
      throw new KnowledgeError(
        400,
        "Document text cannot be edited as a note.",
      );
    const current = source.revisions.find(
      (revision) => revision.version === source.version,
    );
    if (!current)
      throw new KnowledgeError(
        503,
        "Source content is temporarily unavailable.",
      );
    const body = source.kind === "note" ? (input.body ?? current.body) : null;
    const revision: SourceRevision = {
      ...current,
      version: source.version + 1,
      title: input.title,
      body,
      contentHash:
        source.kind === "note" ? hash(body ?? "") : current.contentHash,
      createdAt: now(),
      createdBy: actor.userId,
    };
    return repository.update(actor, id, input.expectedVersion, {
      title: input.title,
      visibility: input.visibility,
      revision,
    });
  }

  async function download(actor: Actor, id: string, version?: number) {
    const source = await get(actor, id);
    const revision = source.revisions.find(
      (item) => item.version === (version ?? source.version),
    );
    if (source.kind !== "document" || !revision?.blobKey || !revision.filename)
      throw new KnowledgeError(404, "Original not found.");
    if (!deps.index || !(await deps.index.isClean(actor, id, revision.version)))
      throw new KnowledgeError(
        409,
        "This original is quarantined until malware scanning succeeds.",
      );
    const bytes = await blobs.get(revision.blobKey);
    // Check again after storage I/O so a concurrent revocation cannot release the file.
    await get(actor, id);
    if (!(await deps.index.isClean(actor, id, revision.version)))
      throw new KnowledgeError(
        409,
        "This original is no longer cleared for download.",
      );
    return { bytes, filename: revision.filename };
  }

  async function remove(actor: Actor, id: string, expectedVersion: number) {
    const source = await repository.getForDeletion(actor, id);
    if (
      !source ||
      source.firmId !== actor.firmId ||
      source.createdBy !== actor.userId
    )
      throw new KnowledgeError(404, "Source not found.");
    await repository.delete(actor, id, expectedVersion);
    const keys = new Set(
      source.revisions.flatMap((revision) =>
        revision.blobKey ? [revision.blobKey] : [],
      ),
    );
    for (const key of keys) await blobs.remove(key);
    await repository.purgeContent(actor, id);
  }

  return {
    list: async (actor: Actor) =>
      (await repository.list(actor)).filter((source) => canRead(actor, source)),
    get,
    createNote,
    upload,
    edit,
    download,
    remove,
    search: async (actor: Actor, query: string, kind?: Source["kind"]) => {
      if (!deps.index)
        throw new KnowledgeError(503, "Content search is not configured.");
      return deps.index.search(actor, query, kind);
    },
    passage: async (actor: Actor, sourceId: string, passageId: string) => {
      if (!deps.index)
        throw new KnowledgeError(503, "Content search is not configured.");
      const passage = await deps.index.passage(actor, sourceId, passageId);
      if (!passage)
        throw new KnowledgeError(
          404,
          "Passage not found. Search again for current results.",
        );
      return passage;
    },
    retry: async (actor: Actor, id: string, expectedVersion: number) => {
      if (!deps.index)
        throw new KnowledgeError(503, "Processing is not configured.");
      await deps.index.retry(actor, id, expectedVersion);
      return get(actor, id);
    },
  };
}

export type KnowledgeLibrary = ReturnType<typeof createKnowledgeLibrary>;
