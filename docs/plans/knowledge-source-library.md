# Knowledge source library — implementation progress

Branch: MichaelF/research-diligence-mvp

## Authorized scope

Implement the first usable source-library slice from `docs/prds/knowledge-search.md` in `apps/web` (confirmed by the user). The former standalone replica is consolidated into `apps/web`; preserve its public website and account routes. Do not commit, push, or deploy as part of this request.

## Current stage — source library

- [x] Domain ports and access policy; immutable revisions and optimistic concurrency.
- [x] PostgreSQL repository and generated migration; private local blob adapter.
- [x] Access-controlled APIs for listing, uploading, downloading, notes, revisions, visibility, and deletion.
- [x] Library UI with empty/error/loading states and note editing.
- [x] Local database integration checks, application/API tests, build/typecheck, browser flow, and independent review.

## Decisions

- No identity from client-supplied firm/user headers. Concurrent workspace work introduced Clerk and the pipeline firm-member directory; the composition adapter now resolves real sessions through that directory. Missing configuration/membership fails closed. Explicit opt-in local development mode supplies a fixed actor only outside production and on a loopback hostname.
- Originals use a private local filesystem adapter for this stage, with an injectable storage port. Hosted object storage, scanner, retention enforcement, and workers remain rollout gates.
- Documents remain Uploaded / awaiting processing; notes remain Saved / not indexed. Do not claim scanning, extraction, or search readiness.
- Basic content validation and limits precede storage. Originals are downloaded as attachments with no inline execution.
- Only source authors edit/delete or change visibility; firm-shared sources are readable by firm members. Library notes retain complete revisions.
- Initial metadata has title and visibility. Company/deal links await accessible identity contracts.
- This is one authorized implementation stage. Stop after verified delivery of this slice; indexing and RAG are subsequent work.

## Verification — 24 October 2026

- Migration `0004_knowledge_library.sql` generated against the existing migration snapshot and applied successfully to disposable local `knowledge_library_test`. No remote database was touched.
- Focused application/API/filesystem/database suite: 57 passed, including 20 document-format validation fixtures. PostgreSQL tests cover real transaction rollback, concurrent optimistic updates, firm/privacy isolation, idempotent creation, tombstones, purge, and audit.
- Full web unit suite with local `DATABASE_URL`: 85 passed, 18 opt-in database tests skipped. The six knowledge PostgreSQL tests passed separately with `TEST_DATABASE_URL` configured.
- Environment-package tests: six passed. Feature-scoped Biome checks and environment lint passed. Whole-web lint remains affected by formatting/lint issues in concurrently added site and other-domain files; no unrelated files were auto-fixed.
- Type checking and production build passed; generated routes include library, collection API, source API, and original download.
- Actual production server returned 401 for an anonymous library request even with `KNOWLEDGE_DEV_MODE=true`, confirming the development bypass is disabled in production. Real Clerk login and membership provisioning still need verification before shared rollout.
- Browser verification used an isolated localhost server on port 3117, the disposable test database, a private local storage directory, and explicitly enabled development identity. No messaging/provider invocation is implemented in this feature; no real research data was used.
- Browser flows passed: empty library; create private note; edit content and visibility; inspect original revision; upload synthetic text file through file chooser; download byte-exact original; combined type/title filters and no-results state; conflict response retaining draft; deletion removing source and blob. API deletion replay returned 204 and reads returned 404; database revision rows were removed.
- Desktop and 390px mobile screenshots inspected, with document width equal to viewport width. Table scrolling remains contained. Evidence: `.impeccable/review/knowledge/desktop.png` and `mobile.png` (local ignored artifacts).
- Independent review found and verified fixes for two UI request races. The follow-up review found no new concrete regression. Independent finish review requested a Workspace breadcrumb correction to `/dashboard/`; verdict pass confirmed it resolved.
- Backup-production testing was skipped: this stage uses disposable source fixtures and no production-derived data or storage is necessary. Actual remote login, distributed storage, and extraction behavior are not claimed as tested.

## Handoff

Setup, API contracts, known limitations, and rollout gates are in `docs/knowledge-source-library.md`. Source UI design notes are local to `apps/web/src/app/knowledge/DESIGN.md`.

Next authorized implementation should establish scanner/quarantine processing and durable ingestion before publishing an extracted/indexed source. Do not represent the current Uploaded or Saved states as search-ready. Company/deal linking, file replacement, indexing, and RAG remain outstanding in the wider domain plan.
