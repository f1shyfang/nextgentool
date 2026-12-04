# Knowledge source library and searchable content

The Knowledge & Search surface is `/knowledge/` in `apps/web`, linked from the signed-in dashboard.

## Available behavior

- Upload one PDF, DOCX, UTF-8 Markdown, or text file at a time (maximum 10 MiB).
- Create plain-text research notes up to 100,000 characters.
- Choose private or firm visibility; new forms default to private. Only authors edit, retry, delete, or change visibility.
- Keep immutable revisions, reject stale edits, and inspect older note versions.
- Scan original document bytes with ClamAV before extraction or download. Scanner failures never count as clean results.
- Extract text with page, paragraph, or line locations and publish a complete searchable generation.
- Search indexed content using PostgreSQL English full-text search, inspect excerpts, and open full passages linked to the exact source revision.
- Filter library metadata separately by title/type and content results by document/note.
- Inspect processing status and safe failure messages, refresh status without losing an editing draft, and retry failed processing.
- Delete a source, immediately revoke its search/download/passage access, cancel jobs, and remove originals, revisions, jobs, and indexed passages.

Semantic retrieval, embeddings, and generated answers are not implemented in this stage. Scanned/image-only PDFs that need OCR fail visibly with no extractable text; OCR is not implemented. DOCX tables become ordinary text, without a promise of structured numeric or layout interpretation.

## Run locally

1. Configure a local PostgreSQL `DATABASE_URL` as described in the repository README.
2. Run `pnpm db:migrate`. Migration `0004_knowledge_library.sql` creates the library; `0006_knowledge_ingestion.sql` adds jobs/passages and queues existing live current revisions.
3. Configure a private ClamAV daemon with current official signature databases, a stream limit above 10 MiB, and scan limits appropriate for the accepted file sizes. `CLAMAV_HOST` defaults to `127.0.0.1`, `CLAMAV_PORT` to `3310`. Keep the endpoint private. Configure `AlertExceedsMax yes` so scanner limit exhaustion does not silently produce a clean verdict. Manage signature updates with FreshClam and reload ClamAV after updates.
4. For a local-only fixed identity, set `KNOWLEDGE_DEV_MODE=true` in `apps/web/.env`. It defaults to false, requires a loopback hostname, and is disabled in production. Bind development servers to localhost; do not expose this mode on a shared network.
5. Run the web app with `pnpm dev` and the separate worker with the command below. Both must use the same database and private storage.

```sh
# From repository root; run continuously while developing.
pnpm --filter @repo/web knowledge:worker

# Process one eligible job, or drain currently eligible jobs and exit.
pnpm --filter @repo/web knowledge:worker --once
pnpm --filter @repo/web knowledge:worker --drain
```

`--drain` does not wait for delayed retry backoff. Use the continuous worker to process scheduled retries. The worker can run without a malware daemon for notes, but document jobs fail closed when the daemon is unavailable. There is no development scanning bypass.

The development actor uses firm ID `00000000-0000-4000-8000-000000000001` and user ID `00000000-0000-4000-8000-000000000002`. Its library is distinct from real memberships. Otherwise the server resolves Clerk sessions through the existing enabled pipeline member directory; provision memberships with the pipeline tooling. This adapter is isolated in `apps/web/src/lib/knowledge.ts`. Client headers and request bodies cannot select a firm or actor.

## Private storage and worker deployment

`KNOWLEDGE_STORAGE_PATH` defaults to `.knowledge-storage` relative to the web app's working directory. Use a canonical private path outside `public/`. The local adapter requires directory mode 0700 and file mode 0600, rejects symlinks, and uses immutable server-generated UUID keys that never appear in client responses. Back up storage with PostgreSQL.

This worker is a separate long-running Node process, not part of the Next.js request lifecycle. Supervise it and restart it after infrastructure failures. Deploy it from the `apps/web` working directory with its runtime dependencies, workspace environment package, source modules, and `scripts/knowledge-extract.mjs`. The current CLI uses `tsx`, so the worker installation must include that dependency; a web-only standalone build is insufficient. The extraction runner needs `pdfjs-dist` (including `pdf.worker.mjs`), `fast-xml-parser`, `fflate`, and their dependencies. No parser script or original belongs in public assets.

Multiple workers can share PostgreSQL, but every worker/web instance must see the same private originals. Replace the local blob port with an appropriate private shared/object-storage adapter before deploying across hosts. Run parsers under an operating-system/container memory limit and restricted network/filesystem policy in addition to the implemented child-process protections; the Node heap cap is not an OS sandbox.

## Processing and publication

Saving a new source or revision and enqueueing its version/configuration-specific job occur in the same transaction. The pipeline configuration is `text-v1`.

Jobs move through Queued, Processing, Searchable, Failed, or Blocked. Internal Superseded/Cancelled states prevent old/deleted versions from publishing. Each claim has a fresh token and 120-second lease. Expired jobs can be reclaimed; processing stops after three attempts. Scanner/storage outages back off for five then ten seconds before the remaining attempts. Manual retry resets a failed current job; known-malware jobs cannot be retried.

A document's checksum is checked before scanning. The scanner accepts only a complete clean ClamAV response. Notes are inert plain text and skip malware scanning, while retaining revision/hash checks. Documents remain quarantined until the same content hash has clean scan evidence. A clean original can be downloaded even if subsequent extraction fails. Known infected evidence overrides earlier or later clean verdicts, including results that arrive after a metadata edit or lease expiry.

The parser runs in a credential-free child process with a 256 MiB JavaScript heap cap, 30-second timeout, 10 MiB input cap, and 4 MiB output cap. Extraction allows at most 200 PDF pages, 500,000 extracted characters, and 50 MiB declared DOCX expansion. Malformed/encrypted files, dangerous archive paths/macros, unsupported XML entity declarations, and limit exhaustion fail the whole generation rather than publishing partial results. DOCX entry size and CRC integrity are checked.

Passages are at most 1,600 characters with 160-character overlap within a section. Publication permits at most 2,000 passages and 600,000 indexed characters to account for overlap. A full generation is published atomically only if the source is live, its version is still current, and the processing lease and scan verdict remain eligible.

An ordinary edit retains the previous complete index until publication succeeds. Search results identify the indexed and current source versions; the UI explains when they differ. Search and passage reads always use current firm/visibility rules. Deleted or inaccessible sources return neutral unavailable responses. A malware verdict invalidates all generations of matching content immediately.

Originals and parsed text are not routine log content. Worker output records handled attempts and safe infrastructure failure messages, not source bodies or raw parser errors.

## API

Responses use private/no-store caching. Mutations require a same-origin `Origin` header. Errors return `{ error }` with appropriate 400/401/403/404/409/413/415/503 status codes.

| Method and path | Contract |
|---|---|
| `GET /api/knowledge/sources/` | `{ sources, developmentMode }`; sources include processing state, safe error, attempts, indexed version, and scan state |
| `POST /api/knowledge/sources/` JSON | `{ id: UUID, kind: "note", title, body, visibility }` |
| `POST /api/knowledge/sources/` multipart | Exactly `id`, `title`, `visibility`, and one `file` |
| `GET /api/knowledge/sources/:id/` | Authorized source detail and revisions |
| `PATCH /api/knowledge/sources/:id/` | `{ expectedVersion, title, visibility, body? }`; creates a revision and queues it |
| `DELETE /api/knowledge/sources/:id/` | `{ expectedVersion }`; revokes access, cancels jobs, and cleans content |
| `POST /api/knowledge/sources/:id/retry/` | `{ expectedVersion }`; author-only retry of current failed processing |
| `GET /api/knowledge/search/?q=words&kind=document` | `{ hits }`; `kind` optional, query 1–300 trimmed characters, maximum 50 permission-filtered hits |
| `GET /api/knowledge/sources/:id/passages/:passageId/` | `{ passage }` with text, locator, and source/current versions |
| `GET /api/knowledge/sources/:id/download/?version=N` | Authorized original attachment after clean scan evidence; current version if omitted |

Unknown and inaccessible source/passage IDs return the same 404 response. Search uses the English stemming/stop-word configuration and PostgreSQL web-search query syntax; this is not semantic or multilingual retrieval. Snippets and full passages render as plain text. Result counts and filters cannot reveal restricted sources.

Titles are limited to 200 characters. Creation IDs safely replay the same payload by the same author; conflicting reuse is rejected. Edits use optimistic version checks. Deletion can be retried with the same source ID/version after cleanup failure. A source hidden by its tombstone may require an API retry to finish storage cleanup. Crash-orphaned blobs and `.tmp-*` files still require reconciliation with database references and in-flight operations; durable blob reconciliation is not implemented here.

## Verification and rollout gates

```sh
# Use only a disposable loopback database ending in _test.
DATABASE_URL=postgres://localhost/knowledge_processing_test pnpm db:migrate
DATABASE_URL=postgres://localhost/knowledge_processing_test TEST_DATABASE_URL=postgres://localhost/knowledge_processing_test pnpm --filter @repo/web exec vitest run src/modules/knowledge-search src/app/knowledge/knowledge-library.test.ts
```

Tests cover scanner responses, real child-process extraction fixtures, application/HTTP validation, component interactions, filesystem protections, and PostgreSQL lease/publication/search/privacy/deletion behavior. Database suites opt in through `TEST_DATABASE_URL`, reject nonlocal hosts, and clean only their own fixtures or isolated temporary schemas. The implementation record is `docs/plans/knowledge-processing.md`.

Before shared rollout: verify real Clerk login/membership provisioning, settle canonical platform identity, configure supervised workers and private persistent storage, maintain signed scan databases and scanner limits, apply OS/container resource restrictions, establish firm quotas/rate limits and retention/backup policy, and add durable orphan/deletion reconciliation. No remote migration or deployment is included in this work.

Implementation references: [ClamAV INSTREAM protocol](https://docs.clamav.net/manual/Usage/ClamdProtocol.html), [PDF.js Node text extraction example](https://github.com/mozilla/pdf.js/blob/master/examples/node/getinfo.mjs), and [Drizzle PostgreSQL full-text search](https://orm.drizzle.team/docs/guides/postgresql-full-text-search).
