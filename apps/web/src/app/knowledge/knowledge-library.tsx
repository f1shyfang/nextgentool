"use client";

import Link from "next/link";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type {
  PassageDetail as Passage,
  SearchHit,
} from "../../modules/knowledge-search/domain/processing";
import type {
  SourceDto,
  Visibility,
} from "../../modules/knowledge-search/domain/source";

type Detail = SourceDto & { revisions: NonNullable<SourceDto["revisions"]> };
const endpoint = "/api/knowledge/sources";
const allowedExtensions = /\.(pdf|docx|md|txt)$/i;

class RequestError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new RequestError(
      response.status,
      payload?.error ||
        `Request failed (${response.status}). Please try again.`,
    );
  }
  return response.status === 204 ? (undefined as T) : response.json();
}
function message(error: unknown) {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}
function date(value: string) {
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}
function status(source: SourceDto) {
  if (!source.processing) return "Queued";
  return {
    queued: "Queued",
    processing: "Processing",
    ready: "Searchable",
    failed: "Failed",
    blocked: "Blocked",
    superseded: "Queued",
    cancelled: "Cancelled",
  }[source.processing.state];
}

export default function KnowledgeLibrary() {
  const [sources, setSources] = useState<SourceDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [developmentMode, setDevelopmentMode] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");
  const [contentQuery, setContentQuery] = useState("");
  const [searchKind, setSearchKind] = useState("all");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searchedQuery, setSearchedQuery] = useState("");
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [passage, setPassage] = useState<Passage | null>(null);
  const [passageError, setPassageError] = useState("");
  const [statusRefreshing, setStatusRefreshing] = useState(false);
  const [composer, setComposer] = useState<"note" | "document" | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("private");
  const [revision, setRevision] = useState(0);
  const operation = useRef<"list" | "detail" | "mutation" | "search" | null>(
    "list",
  );
  const selectionRequest = useRef(0);
  const createId = useRef<string | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);

  const composerTitle = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const result = await request<{
      sources: SourceDto[];
      developmentMode: boolean;
    }>(endpoint, { signal });
    setSources(result.sources);
    setDevelopmentMode(result.developmentMode);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal)
      .catch((failure) => {
        if (!controller.signal.aborted) setError(message(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          operation.current = null;
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [refresh]);

  function applyDetail(source: Detail) {
    setDetail(source);
    setTitle(source.title);
    setVisibility(source.visibility);
    setBody(
      source.revisions.find((item) => item.version === source.version)?.body ||
        "",
    );
    setRevision(source.version);
    setConflict(false);
  }
  async function openSource(id: string, version?: number) {
    if (operation.current || creating || saving) return;
    operation.current = "detail";
    const sequence = ++selectionRequest.current;
    setDetailLoading(true);
    setDetailError("");
    setDetail(null);
    try {
      const result = await request<{ source: Detail }>(`${endpoint}/${id}`);
      if (sequence !== selectionRequest.current) return;
      applyDetail(result.source);
      if (
        version &&
        result.source.revisions.some((item) => item.version === version)
      )
        setRevision(version);
      requestAnimationFrame(() => detailHeading.current?.focus());
    } catch (failure) {
      if (sequence === selectionRequest.current)
        setDetailError(message(failure));
    } finally {
      if (sequence === selectionRequest.current) {
        operation.current = null;
        setDetailLoading(false);
      }
    }
  }
  function beginCreate(value: "note" | "document") {
    if (
      operation.current ||
      loading ||
      error ||
      creating ||
      saving ||
      detailLoading
    )
      return;
    setComposer(value);
    setCreateError("");
    createId.current = crypto.randomUUID();
    requestAnimationFrame(() => composerTitle.current?.focus());
  }
  async function createSource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      operation.current ||
      loading ||
      error ||
      creating ||
      saving ||
      detailLoading ||
      !composer
    )
      return;
    const form = event.currentTarget;
    const data = new FormData(form);
    setCreateError("");
    setNotice("");
    const file = data.get("file");
    if (
      composer === "document" &&
      (!(file instanceof File) ||
        !file.size ||
        file.size > 4 * 1024 * 1024 ||
        !allowedExtensions.test(file.name))
    ) {
      setCreateError("Choose a PDF, DOCX, Markdown, or text file up to 4 MiB.");
      return;
    }
    if (!createId.current) createId.current = crypto.randomUUID();
    const id = createId.current;
    data.set("id", id);
    operation.current = "mutation";
    setCreating(true);
    try {
      const result = await request<{ source: Detail }>(
        endpoint,
        composer === "document"
          ? { method: "POST", body: data }
          : {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                id,
                kind: "note",
                title: data.get("title"),
                body: data.get("body"),
                visibility: data.get("visibility"),
              }),
            },
      );
      setSources((previous) => [
        result.source,
        ...previous.filter((item) => item.id !== result.source.id),
      ]);
      ++selectionRequest.current;
      setDetailLoading(false);
      setDetailError("");
      applyDetail(result.source);
      setComposer(null);
      createId.current = null;
      setNotice(
        result.source.kind === "note"
          ? "Note saved and queued for indexing."
          : "Document uploaded and queued for scanning, text extraction, and indexing.",
      );
    } catch (failure) {
      setCreateError(message(failure));
    } finally {
      operation.current = null;
      setCreating(false);
    }
  }
  async function saveSource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !detail ||
      operation.current ||
      creating ||
      saving ||
      conflict ||
      !detail.canEdit
    )
      return;
    operation.current = "mutation";
    setSaving(true);
    setDetailError("");
    setNotice("");
    try {
      const result = await request<{ source: Detail }>(
        `${endpoint}/${detail.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expectedVersion: detail.version,
            title,
            visibility,
            ...(detail.kind === "note" ? { body } : {}),
          }),
        },
      );
      applyDetail(result.source);
      setSources((previous) =>
        previous.map((source) =>
          source.id === result.source.id ? result.source : source,
        ),
      );
      setNotice(`Saved version ${result.source.version}.`);
    } catch (failure) {
      setDetailError(message(failure));
      setConflict(failure instanceof RequestError && failure.status === 409);
    } finally {
      operation.current = null;
      setSaving(false);
    }
  }
  async function deleteSource() {
    if (
      !detail ||
      operation.current ||
      creating ||
      saving ||
      conflict ||
      !detail.canEdit ||
      !window.confirm(
        `Delete “${detail.title}” and its version history? This cannot be undone.`,
      )
    )
      return;
    operation.current = "mutation";
    setSaving(true);
    setDetailError("");
    try {
      await request<void>(`${endpoint}/${detail.id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion: detail.version }),
      });
      setSources((previous) =>
        previous.filter((source) => source.id !== detail.id),
      );
      setDetail(null);
      setNotice("Source deleted.");
    } catch (failure) {
      setDetailError(message(failure));
      setConflict(failure instanceof RequestError && failure.status === 409);
    } finally {
      operation.current = null;
      setSaving(false);
    }
  }
  async function searchContent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (operation.current) return;
    const q = contentQuery.trim();
    if (!q || q.length > 300) return;
    operation.current = "search";
    setSearchLoading(true);
    setSearchError("");
    setPassage(null);
    setPassageError("");
    setHits(null);
    setSearchedQuery(q);
    try {
      const params = new URLSearchParams({ q });
      if (searchKind !== "all") params.set("kind", searchKind);
      const result = await request<{ hits: SearchHit[] }>(
        `/api/knowledge/search/?${params}`,
      );
      setHits(result.hits);
    } catch (failure) {
      setSearchError(message(failure));
    } finally {
      operation.current = null;
      setSearchLoading(false);
    }
  }
  async function openPassage(hit: SearchHit) {
    if (operation.current) return;
    operation.current = "search";
    setSearchLoading(true);
    setPassage(null);
    setPassageError("");
    try {
      const result = await request<{ passage: Passage }>(
        `${endpoint}/${hit.sourceId}/passages/${hit.passageId}/`,
      );
      setPassage(result.passage);
    } catch (failure) {
      setPassageError(
        failure instanceof RequestError && failure.status === 404
          ? "This passage is no longer available. Search again to refresh your results."
          : message(failure),
      );
    } finally {
      operation.current = null;
      setSearchLoading(false);
    }
  }
  async function refreshProcessing() {
    if (operation.current) return;
    operation.current = "list";
    setStatusRefreshing(true);
    setNotice("");
    try {
      await refresh();
      if (detail) {
        const result = await request<{ source: Detail }>(
          `${endpoint}/${detail.id}`,
        );
        if (result.source.version === detail.version) {
          setDetail((current) =>
            current
              ? { ...current, processing: result.source.processing }
              : current,
          );
        } else {
          setConflict(true);
          setDetailError(
            "A newer version is available. Your draft has been preserved.",
          );
        }
      }
      setNotice("Processing status refreshed.");
    } catch (failure) {
      setNotice(`Could not refresh processing status. ${message(failure)}`);
    } finally {
      operation.current = null;
      setStatusRefreshing(false);
    }
  }
  async function retryProcessing() {
    if (
      !detail ||
      operation.current ||
      !detail.canEdit ||
      detail.processing?.state !== "failed"
    )
      return;
    operation.current = "mutation";
    setSaving(true);
    setDetailError("");
    try {
      const result = await request<{ source: Detail }>(
        `${endpoint}/${detail.id}/retry/`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion: detail.version }),
        },
      );
      setDetail((current) =>
        current
          ? { ...current, processing: result.source.processing }
          : current,
      );
      setSources((previous) =>
        previous.map((source) =>
          source.id === result.source.id ? result.source : source,
        ),
      );
      setNotice("Source queued for processing again.");
    } catch (failure) {
      setDetailError(message(failure));
      setConflict(failure instanceof RequestError && failure.status === 409);
    } finally {
      operation.current = null;
      setSaving(false);
    }
  }
  const createDisabled =
    creating ||
    saving ||
    loading ||
    detailLoading ||
    searchLoading ||
    statusRefreshing ||
    !!error;
  const filtered = sources.filter(
    (source) =>
      (kind === "all" || source.kind === kind) &&
      source.title.toLowerCase().includes(query.toLowerCase()),
  );
  const viewedRevision = detail?.revisions.find(
    (item) => item.version === revision,
  );
  const viewingCurrent = revision === detail?.version;

  return (
    <main className="knowledge-shell">
      <nav aria-label="Breadcrumb">
        <Link href="/dashboard/">Workspace</Link>
        <span aria-hidden="true"> / </span>
        <span>Knowledge &amp; Search</span>
      </nav>
      <header className="knowledge-header">
        <div>
          <h1>Source library</h1>
          <p>
            Keep your documents and notes together, with a history of every
            saved version.
          </p>
        </div>
        <div className="knowledge-actions">
          <button
            type="button"
            onClick={() => beginCreate("note")}
            disabled={createDisabled}
          >
            New note
          </button>
          <button
            className="primary"
            type="button"
            onClick={() => beginCreate("document")}
            disabled={createDisabled}
          >
            Upload document
          </button>
        </div>
      </header>
      <p className="knowledge-scope">
        Uploaded documents are scanned, then their text is extracted and
        indexed. Search matches words in indexed documents and notes. Semantic
        search and cited answers are coming later.
      </p>
      {developmentMode && (
        <p className="knowledge-banner">
          Local development library. Shared use requires configured
          authentication and firm membership.
        </p>
      )}
      <div role="status" aria-live="polite" className="knowledge-notice">
        {notice}
      </div>
      {composer && (
        <section
          className="knowledge-composer"
          aria-labelledby="composer-title"
        >
          <h2 id="composer-title">
            {composer === "note" ? "New note" : "Upload document"}
          </h2>
          <form
            key={composer}
            onSubmit={createSource}
            onChange={() => {
              if (operation.current) return;
              createId.current = null;
            }}
          >
            <div className="knowledge-form-row">
              <label>
                Title
                <input
                  ref={composerTitle}
                  name="title"
                  required
                  maxLength={200}
                  placeholder={
                    composer === "note"
                      ? "Give your note a title"
                      : "Give your document a title"
                  }
                  disabled={createDisabled}
                />
              </label>
              <label>
                Visibility
                <select
                  name="visibility"
                  defaultValue="private"
                  disabled={createDisabled}
                >
                  <option value="private">Private — only you</option>
                  <option value="firm">Firm — your team</option>
                </select>
              </label>
            </div>
            {composer === "note" ? (
              <label>
                Note
                <textarea
                  name="body"
                  required
                  maxLength={100000}
                  rows={9}
                  disabled={createDisabled}
                />
                <span className="knowledge-hint">
                  Plain text. Up to 100,000 characters.
                </span>
              </label>
            ) : (
              <label>
                Document
                <input
                  type="file"
                  name="file"
                  accept=".pdf,.docx,.md,.txt"
                  required
                  disabled={createDisabled}
                />
                <span className="knowledge-hint">
                  PDF, DOCX, Markdown, or plain text. Maximum 4 MiB. Downloads
                  become available after a clean scan. Image-only documents need
                  selectable text; OCR is not available.
                </span>
              </label>
            )}
            <p className="knowledge-hint">
              Private sources are visible only to you. Firm sources are visible
              to members of your firm.
            </p>
            {createError && (
              <p role="alert" className="knowledge-error">
                {createError}
              </p>
            )}
            <div className="knowledge-actions">
              <button
                type="submit"
                className="primary"
                disabled={createDisabled}
              >
                {creating
                  ? "Saving…"
                  : composer === "note"
                    ? "Save note"
                    : "Upload document"}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (!operation.current) setComposer(null);
                }}
                disabled={createDisabled}
              >
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}
      <section aria-labelledby="search-title">
        <h2 id="search-title">Search source content</h2>
        <form onSubmit={searchContent}>
          <div className="knowledge-search-controls">
            <label>
              Words to search
              <input
                type="search"
                required
                maxLength={300}
                value={contentQuery}
                onChange={(event) => setContentQuery(event.target.value)}
                placeholder="Search document text and notes"
              />
            </label>
            <label>
              Search source type
              <select
                value={searchKind}
                onChange={(event) => setSearchKind(event.target.value)}
              >
                <option value="all">All types</option>
                <option value="document">Documents</option>
                <option value="note">Notes</option>
              </select>
            </label>
            <button
              className="primary"
              type="submit"
              disabled={createDisabled || !contentQuery.trim()}
            >
              {searchLoading ? "Searching…" : "Search content"}
            </button>
          </div>
        </form>
        <p className="knowledge-hint">
          Only indexed content you can access appears here. Refresh processing
          status below after uploading or saving.
        </p>
        {searchError && (
          <p role="alert" className="knowledge-error">
            {searchError} Try searching again.
          </p>
        )}
        {hits && (
          <div aria-live="polite">
            <p>
              {hits.length === 0
                ? `No passages match “${searchedQuery}”. Try different words or check processing status.`
                : `${hits.length} matching passages for “${searchedQuery}”`}
            </p>
            <ul className="knowledge-search-results">
              {hits.map((hit) => (
                <li key={`${hit.sourceId}:${hit.passageId}`}>
                  <h3>
                    <button
                      className="knowledge-source-link"
                      type="button"
                      onClick={() => openPassage(hit)}
                      disabled={createDisabled}
                    >
                      {hit.title}
                    </button>
                  </h3>
                  <p className="knowledge-hint">
                    {hit.kind === "note" ? "Note" : "Document"} · Version{" "}
                    {hit.sourceVersion} · {hit.locator}
                    {hit.sourceVersion !== hit.currentVersion
                      ? ` · Current version ${hit.currentVersion} is awaiting indexing`
                      : ""}
                  </p>
                  <p className="knowledge-excerpt">{hit.excerpt}</p>
                  <button
                    type="button"
                    onClick={() => openPassage(hit)}
                    disabled={createDisabled}
                  >
                    Open passage
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {passageError && (
          <p role="alert" className="knowledge-error">
            {passageError}
          </p>
        )}
        {passage && (
          <div className="knowledge-passage">
            <h3>{passage.title}</h3>
            <p className="knowledge-hint">
              Version {passage.sourceVersion} · {passage.locator}
            </p>
            <pre>{passage.text}</pre>
            <div className="knowledge-actions">
              <button
                type="button"
                onClick={() =>
                  openSource(passage.sourceId, passage.sourceVersion)
                }
                disabled={createDisabled}
              >
                Open source · version {passage.sourceVersion}
              </button>
              <button
                type="button"
                onClick={() => setPassage(null)}
                disabled={createDisabled}
              >
                Close passage
              </button>
            </div>
          </div>
        )}
      </section>
      <section aria-labelledby="sources-title">
        <div className="knowledge-detail-heading">
          <h2 id="sources-title">Your sources</h2>
          <button
            type="button"
            onClick={refreshProcessing}
            disabled={createDisabled}
          >
            {statusRefreshing ? "Refreshing…" : "Refresh processing status"}
          </button>
        </div>
        <div className="knowledge-filters">
          <label>
            Filter by title
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Find a source by title"
            />
          </label>
          <label>
            Source type
            <select
              value={kind}
              onChange={(event) => setKind(event.target.value)}
            >
              <option value="all">All types</option>
              <option value="document">Documents</option>
              <option value="note">Notes</option>
            </select>
          </label>
        </div>
        <p className="knowledge-hint">
          Filters match library titles and types only.
        </p>
        {loading ? (
          <p role="status">Loading your sources…</p>
        ) : error ? (
          <div className="knowledge-error" role="alert">
            <p>{error}</p>
            <button
              type="button"
              disabled={creating || saving}
              onClick={async () => {
                if (operation.current || creating || saving) return;
                operation.current = "list";
                setLoading(true);
                setError("");
                try {
                  await refresh();
                } catch (failure) {
                  setError(message(failure));
                } finally {
                  operation.current = null;
                  setLoading(false);
                }
              }}
            >
              Retry loading library
            </button>
          </div>
        ) : sources.length === 0 ? (
          <div className="knowledge-empty">
            <h3>Your library starts here</h3>
            <p>Upload a document or write a note to keep your first source.</p>
            <button
              type="button"
              disabled={createDisabled}
              onClick={() => beginCreate("note")}
            >
              Write your first note
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <p className="knowledge-empty">
            No sources match these filters. Try another title or source type.
          </p>
        ) : (
          <div className="knowledge-table-scroll">
            <table>
              <caption className="sr-only">Sources in your library</caption>
              <thead>
                <tr>
                  <th scope="col">Title</th>
                  <th scope="col">Type</th>
                  <th scope="col">Visibility</th>
                  <th scope="col">Status</th>
                  <th scope="col">Updated</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((source) => (
                  <tr key={source.id} aria-selected={detail?.id === source.id}>
                    <td>
                      <button
                        className="knowledge-source-link"
                        type="button"
                        onClick={() => openSource(source.id)}
                        disabled={createDisabled}
                      >
                        {source.title}
                      </button>
                      <span className="knowledge-version">
                        Version {source.version}
                      </span>
                    </td>
                    <td>{source.kind === "note" ? "Note" : "Document"}</td>
                    <td>
                      {source.visibility === "private" ? "Private" : "Firm"}
                    </td>
                    <td>
                      {status(source)}
                      {source.processing?.indexedVersion != null &&
                        source.processing.indexedVersion !== source.version && (
                          <span className="knowledge-version">
                            Version {source.processing.indexedVersion} still
                            searchable
                          </span>
                        )}
                    </td>
                    <td>
                      <time dateTime={source.updatedAt}>
                        {date(source.updatedAt)}
                      </time>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {(detailLoading || detailError || detail) && (
        <section
          className="knowledge-detail"
          aria-labelledby="detail-title"
          aria-busy={detailLoading}
        >
          <div className="knowledge-detail-heading">
            <h2 id="detail-title" tabIndex={-1} ref={detailHeading}>
              {detailLoading
                ? "Loading source…"
                : detail?.title || "Source details"}
            </h2>
            {!saving && !creating && (
              <button
                type="button"
                disabled={createDisabled}
                onClick={() => {
                  if (operation.current || creating || saving) return;
                  operation.current = null;
                  ++selectionRequest.current;
                  setDetail(null);
                  setDetailLoading(false);
                  setDetailError("");
                }}
              >
                Close details
              </button>
            )}
          </div>
          {detailError && (
            <div role="alert" className="knowledge-error">
              <p>{detailError}</p>
              {conflict && detail && (
                <>
                  <p>
                    Your draft is still here. Copy any changes you want to keep
                    before reloading.
                  </p>
                  <button
                    type="button"
                    disabled={saving || creating}
                    onClick={() => openSource(detail.id)}
                  >
                    Reload latest and discard draft
                  </button>
                </>
              )}
            </div>
          )}
          {detail && (
            <>
              <p className="knowledge-hint">
                {status(detail)} · Created {date(detail.createdAt)}
              </p>
              {detail.processing?.indexedVersion != null &&
                detail.processing.indexedVersion !== detail.version && (
                  <p className="knowledge-hint">
                    Version {detail.processing.indexedVersion} remains
                    searchable while version {detail.version} awaits indexing.
                  </p>
                )}
              {detail.processing?.error && (
                <p className="knowledge-error">{detail.processing.error}</p>
              )}
              {detail.canEdit && detail.processing?.state === "failed" && (
                <button
                  type="button"
                  onClick={retryProcessing}
                  disabled={createDisabled || conflict}
                >
                  Retry processing
                </button>
              )}
              <label className="knowledge-revisions">
                Version history
                <select
                  value={revision}
                  disabled={createDisabled}
                  onChange={(event) => {
                    if (!operation.current)
                      setRevision(Number(event.target.value));
                  }}
                >
                  {detail.revisions.map((item) => (
                    <option key={item.version} value={item.version}>
                      Version {item.version}
                      {item.version === detail.version ? " (current)" : ""} —{" "}
                      {date(item.createdAt)}
                    </option>
                  ))}
                </select>
              </label>
              {!viewingCurrent ? (
                <div className="knowledge-history">
                  <h3>{viewedRevision?.title}</h3>
                  {detail.kind === "note" ? (
                    <pre>{viewedRevision?.body}</pre>
                  ) : (
                    <p>{viewedRevision?.filename}</p>
                  )}
                  <p className="knowledge-hint">
                    Previous version. Select the current version to edit.
                  </p>
                </div>
              ) : (
                <form onSubmit={saveSource}>
                  <div className="knowledge-form-row">
                    <label>
                      Title
                      <input
                        required
                        maxLength={200}
                        value={title}
                        onChange={(event) => {
                          if (!operation.current) setTitle(event.target.value);
                        }}
                        disabled={!detail.canEdit || createDisabled}
                      />
                    </label>
                    <label>
                      Visibility
                      <select
                        value={visibility}
                        onChange={(event) =>
                          !operation.current &&
                          setVisibility(event.target.value as Visibility)
                        }
                        disabled={!detail.canEdit || createDisabled}
                      >
                        <option value="private">Private — only you</option>
                        <option value="firm">Firm — your team</option>
                      </select>
                    </label>
                  </div>
                  {detail.kind === "note" ? (
                    <label>
                      Note
                      <textarea
                        required
                        maxLength={100000}
                        rows={12}
                        value={body}
                        onChange={(event) => {
                          if (!operation.current) setBody(event.target.value);
                        }}
                        disabled={!detail.canEdit || createDisabled}
                      />
                    </label>
                  ) : (
                    <p>
                      {viewedRevision?.filename} ·{" "}
                      {viewedRevision?.byteSize?.toLocaleString()} bytes
                    </p>
                  )}
                  {detail.canEdit ? (
                    <div className="knowledge-actions">
                      <button
                        type="submit"
                        className="primary"
                        disabled={createDisabled || conflict}
                      >
                        {saving ? "Saving…" : "Save new version"}
                      </button>
                      <button
                        className="knowledge-danger"
                        type="button"
                        onClick={deleteSource}
                        disabled={createDisabled || conflict}
                      >
                        Delete source
                      </button>
                    </div>
                  ) : (
                    <p className="knowledge-hint">
                      Only the source owner can edit or delete this source.
                    </p>
                  )}
                </form>
              )}
              {detail.kind === "document" && (
                <p>
                  {detail.processing?.scanState === "clean" ? (
                    <a
                      className="knowledge-download"
                      href={`${endpoint}/${detail.id}/download?version=${revision}`}
                    >
                      Download original · version {revision}
                    </a>
                  ) : (
                    <span className="knowledge-hint">
                      Download unavailable until the document passes its scan.
                    </span>
                  )}
                </p>
              )}
            </>
          )}
        </section>
      )}
    </main>
  );
}
