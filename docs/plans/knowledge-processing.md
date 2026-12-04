# Knowledge processing — implementation progress

Branch: MichaelF/research-diligence-mvp

## Authorized scope

Continue the source library in `apps/web` with scanning, text extraction, durable indexing, and searchable documents and notes. User authorized this next stage on 24 October 2026. Preserve other domains and shared workspace work. Do not commit, push, deploy, or migrate a remote database.

## Current stage

- [x] Define job leases, safe scan outcomes, extracted sections, and search contracts.
- [x] Queue new source versions atomically; migrate existing live sources into the queue.
- [x] Add ClamAV fail-closed scanner and isolated bounded PDF/DOCX/text extraction.
- [x] Add PostgreSQL job store, active generation publication, passage full-text index, and current-policy search.
- [x] Add worker CLI, processing status, retry, passage context, and content-search APIs/UI.
- [x] Verify local migrations, scanner/worker, supported document journeys, failure recovery, access/deletion/lease isolation, and independent review.

## Decisions

- This stage delivers PostgreSQL full-text keyword search using the English text-search configuration, not embeddings or generated answers. No model API or credentials are needed.
- Jobs live in PostgreSQL with version/configuration uniqueness, bounded retry, leases, and fencing. The worker is a separate CLI process, never a fire-and-forget HTTP task.
- Scan original bytes before extracting. No scanner bypass, including in development. Download originals only after a clean verdict on the same source content hash. Known malware invalidates any previously active index and overrides older clean verdicts.
- Note text is plain text and skips malware scanning, but retains hash/version integrity checks. Text is rendered as text throughout the UI.
- Parse originals in a separate credential-free Node child process, with timeout, heap, input/output, page, archive expansion, text, and passage limits. OCR remains out of scope; no extractable text is a visible failure, never a successful empty index.
- Publish a complete generation atomically only for a live source's current version and active lease. Keep a previous ready generation searchable while an ordinary replacement processes; show its version. Permissions always use the current source policy.
- Deletion cancels jobs and clears indexed passages in its tombstone transaction. Late workers cannot reintroduce deleted or superseded content.
- UI uses explicit status refresh rather than polling over an editing draft. Search returns plain excerpts, source version, and page/section/line locators, with full passage context.

## Verification — 24 October 2026

- Generated migration `0006_knowledge_ingestion.sql`, including deterministic backfill job IDs, and applied it to the existing disposable `knowledge_library_test` and a fresh `knowledge_processing_test`. Existing live note backfill was processed successfully. No remote database was touched.
- Feature suite: **120 tests passed**, including six React component tests and twelve real PostgreSQL source/ingestion tests. The ingestion suite uses its own temporary schema so its global queue cannot consume another suite's fixtures.
- Full web suite with the disposable local database: **208 passed, 13 skipped** (other opt-in suites). Feature lint, whitespace checks, TypeScript checks, and production build passed. Whole-web lint still reports three unrelated formatting/import errors in concurrently changed files; they were not auto-fixed.
- Real ClamAV daemon with official signed definitions tested PDF, DOCX, Markdown, UTF-8 text, and note journeys. All five source types became searchable through live APIs with correct page/paragraph/line/note locations. Cleared original downloads matched the input bytes.
- Before processing, a document download returned 409 and no matching passage was searchable. The standard harmless antivirus verification fixture was detected by the real daemon, became Blocked, and remained unavailable for download/search.
- With the scanner deliberately unreachable for a disposable fixture, three bounded attempts ended in Failed with no searchable content. Manual retry reset the attempt count; restoring scanning produced a searchable generation.
- A note revision retained the previous complete generation while queued, including explicit indexed/current version metadata. After processing, its new term was searchable and the old term disappeared. Deleting a processed fixture immediately removed its search result and returned 404 for its prior passage. Antivirus/recovery test originals were then removed through the authorized local API.
- Independent review found a late-malware-verdict race across metadata changes/lease expiry. The fix records verified infection evidence for immutable content even after supersession, blocks all matching-hash generations, and clears the active index. Six isolated PostgreSQL ingestion tests pass, including superseded, expired-token, and later-clean-verdict regressions. Follow-up review confirmed the finding resolved with no new concrete regression.
- Live browser rendered processing status and the content-search interface, but its controller did not deliver button activations reliably. Temporary diagnostic instrumentation was removed. Six jsdom/user-event tests independently exercised actual component handlers for source opening/creation, search→passage→historic version, stale passage errors, retry, draft-preserving status refresh, and download gating. This is not claimed as complete live-browser interaction coverage.
- Inspected full-page desktop1280×900, mobile390×844, and panel503×900 captures. Mobile document width equals viewport width. The design detector reported no findings. An independent finish reviewer inspected all three captures and source and returned Ship at that narrow visual scope. Evidence lives in ignored `.impeccable/review/knowledge-processing/`.
- A production server smoke attempt was blocked by concurrently changing shared `.next` artifacts (missing prerender manifest), before the new search handler ran. Production compilation passed separately; anonymous/context validation is covered at the HTTP boundary. Real Clerk login and deployed worker/storage behavior remain rollout checks.
- Backup-production testing was unnecessary: these flows use disposable synthetic documents, a local database, and private local storage. No production-derived documents, external model calls, or notifications were used.

## Local preview and handoff

- Preview remains `http://localhost:3117/knowledge/` against `knowledge_library_test` using the explicit development identity.
- A continuous knowledge worker is running against that disposable database. Its dedicated local ClamAV endpoint is `127.0.0.1:3357`, with the task's signed definitions/configuration under ignored `tmp/knowledge-clamav/`. The regular application default remains port3310; use the matching endpoint when restarting this preview worker.
- General setup, CLI flags, parser dependencies, operational limits, and rollout prerequisites are in `docs/knowledge-source-library.md`.
- OCR, semantic/vector retrieval, generated cited answers, hosted storage, firm quotas, and durable blob reconciliation remain future work. Do not describe this full-text stage as semantic RAG.
