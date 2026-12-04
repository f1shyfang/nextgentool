# Research and Diligence build

Branch: MichaelF/research-diligence-mvp
Specification: docs/prds/research-and-diligence.md

## Stages

- [x] Foundation and private persistence
- [x] Documents, notes, and memo application workflows
- [x] Research workspace UI and authenticated HTTP adapters
- [x] Integration, browser verification, and independent review

## Decisions

- Implement in apps/web, the application named in the approved domain plan. Preserve the public website and account work now consolidated into apps/web.
- Reuse Clerk's existing identity provider integration pattern; do not provision a new Clerk application or change account settings. Local firm memberships provide viewer/contributor/admin access without requiring Clerk Organizations.
- Use PostgreSQL with a firm-scoped, locked research aggregate in JSONB for this first small-team MVP. Immutable document/note/memo revision IDs are validated in application transactions. This replaces the proposed normalized table layout, retains atomic revision/history/citation behavior, and should be normalized if volume or contention requires it.
- Local private object storage requires a persistent disk and a single shared filesystem. A storage port allows replacement with hosted object storage. Files are never public; authorized downloads stream through the application.
- ClamAV scanning fails closed. No development clean-scan bypass in shipped routes.
- Provision company/deal references administratively until adjacent domains provide their canonical registries. These are real configured references, never synthetic production fixtures.
- No remote writes, deployment, push, or PR creation are needed to deliver local implementation.

## Verification

Application invariant tests; PostgreSQL transaction and tenant isolation tests; real file validation and ClamAV protocol tests; HTTP route tests; browser authoring/edit/conflict workflow; typecheck, lint, build.

## Verification results

- Complete current workspace: 103 application tests and 6 environment tests pass with a disposable local PostgreSQL database, including all research repository tests. One additional targeted storage-reconciliation test also passes. All current migrations applied successfully to that database.
- Five research browser integration tests pass: upload/download, notes and memo authoring, pinned historical evidence, stale-save conflict/rebase, scanner failure/retry, viewer/mobile layout, and archive/discard/restore regression.
- Production build and typecheck pass. Research files and environment additions pass focused Biome checks. Whole-app lint encounters unrelated concurrent domain/imported-site diagnostics; no broad formatting sweep performed.
- Actual production-server signed-out request to /api/research/ returns 403, and /research/ renders the sign-in gate.
- Independent review found replacement-metadata loss, an enabled evidence-removal control during saves, archive draft resurrection, and inconsistent ZIP parsing. Confirmed issues were fixed; final review found no additional material functional issues.
- Browser fixtures inject identity, repository, and inspection ports outside shipped routes. Live signed-in Clerk + production ClamAV verification is still a rollout task; no production accounts or data were created.

## Rollout prerequisites

Provision firm membership and canonical reference IDs; configure existing Clerk keys, private persistent storage, and ClamAV; agree retention/region policy. Follow research-and-diligence-operations.md. No deployment, remote write, commit, push, or PR was performed; other active work shares this checkout.

Storage reconciliation now includes a dry-run-by-default offline command; --apply removes only old objects missing from the complete firm inventory. Historical and quarantined versions are retained. The inspected desktop memo and mobile viewer screenshots received a ship disposition with no material visual blockers.
