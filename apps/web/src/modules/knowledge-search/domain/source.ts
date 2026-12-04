import type { ProcessingInfo } from "./processing";

export type Actor = { firmId: string; userId: string };
export type Visibility = "private" | "firm";
export type SourceKind = "document" | "note";
export type SourceStatus = "uploaded" | "saved";

export type SourceRevision = {
  version: number;
  title: string;
  body: string | null;
  filename: string | null;
  mediaType: string | null;
  byteSize: number | null;
  blobKey: string | null;
  contentHash: string;
  createdAt: Date;
  createdBy: string;
};

export type Source = {
  id: string;
  firmId: string;
  createdBy: string;
  kind: SourceKind;
  title: string;
  visibility: Visibility;
  status: SourceStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  createFingerprint: string;
  processing?: ProcessingInfo;
  activeIndexJobId?: string | null;
};

export type SourceDetail = Source & { revisions: SourceRevision[] };
export type SourceUpdate = {
  title: string;
  visibility: Visibility;
  revision: SourceRevision;
};

export interface SourceRepository {
  list(actor: Actor): Promise<Source[]>;
  get(actor: Actor, id: string): Promise<SourceDetail | null>;
  getForDeletion(actor: Actor, id: string): Promise<SourceDetail | null>;
  create(source: Source, revision: SourceRevision): Promise<SourceDetail>;
  update(
    actor: Actor,
    id: string,
    expectedVersion: number,
    update: SourceUpdate,
  ): Promise<SourceDetail>;
  delete(actor: Actor, id: string, expectedVersion: number): Promise<void>;
  purgeContent(actor: Actor, id: string): Promise<void>;
}

export interface BlobStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  remove(key: string): Promise<void>;
}

export class KnowledgeError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "KnowledgeError";
  }
}

export function canRead(actor: Actor, source: Source): boolean {
  return (
    source.deletedAt === null &&
    source.firmId === actor.firmId &&
    (source.visibility === "firm" || source.createdBy === actor.userId)
  );
}

export function canEdit(actor: Actor, source: Source): boolean {
  return canRead(actor, source) && source.createdBy === actor.userId;
}

export function sourceDto(source: Source | SourceDetail, actor: Actor) {
  return {
    id: source.id,
    title: source.title,
    kind: source.kind,
    visibility: source.visibility,
    status: source.status,
    version: source.version,
    createdAt: source.createdAt.toISOString(),
    updatedAt: source.updatedAt.toISOString(),
    canEdit: canEdit(actor, source),
    processing: source.processing,
    ...("revisions" in source
      ? {
          revisions: source.revisions.map(
            ({
              blobKey: _key,
              contentHash: _hash,
              createdBy: _author,
              ...revision
            }) => ({
              ...revision,
              createdAt: revision.createdAt.toISOString(),
            }),
          ),
        }
      : {}),
  };
}

export type SourceDto = ReturnType<typeof sourceDto>;
