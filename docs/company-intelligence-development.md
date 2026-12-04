# Company Intelligence backend development

The implemented slice provides an authenticated company directory, profiles, sourced facts, manual signals and financing history with evidence/revision controls. Automated external-source ingestion is not available yet.

## Local setup

1. Use the repository's supported Node/pnpm runtime, install dependencies, and configure `apps/web/.env` as described in the root README.
2. Point DATABASE_URL at a local development PostgreSQL database, then run `pnpm db:migrate`. The new migration depends on existing Research firm tables; apply the full journal.
3. Reuse the configured Clerk application. Company API routes use the existing Clerk middleware and require CLERK_SECRET_KEY; no auth bypass exists.
4. Provision a verified Clerk user through the existing offline Research administrator command. `pnpm --filter @repo/web exec tsx scripts/research-admin.ts init <firm-uuid> <firm-name> <clerk-user-id>` creates an initial firm/admin; use `membership <firm-uuid> <clerk-user-id> <viewer|contributor|admin>` in place of the init arguments to grant access to an existing firm. Configure the command environment according to the existing Research setup. Do not provision production access using synthetic users.
5. Run `pnpm dev`. Sign in through the existing Clerk integration and open `/companies/` (also linked from the dashboard). Research members can browse profiles; contributor/admin members can add companies and sourced facts. The UI calls `/api/company-intelligence`.

Company Intelligence deliberately uses Research membership identity, not Pipeline membership. A Pipeline-only member is not automatically authorized; a shared email or Clerk account does not prove that their two firm records are equivalent. Deal Pipeline now supports an explicit administrator-configured firm mapping and checks both memberships for canonical search/selection. See [Pipeline setup](plans/deal-pipeline-setup.md#company-intelligence-integration).

## Available endpoints

All paths below are under `/api/company-intelligence` (the app currently uses trailing slashes). Responses are private/no-store and carry `X-Request-ID`.

| Method | Path | Behavior |
|---|---|---|
| GET | `/companies/` | Search manual company name/domain; query `q`, `limit` (1–100), `after` (UUID cursor) |
| POST | `/companies/` | Create a canonical company |
| POST | `/company-candidates/` | Exact normalized name/domain duplicate preview; body `{ name, domain }` |
| GET | `/companies/:companyId/` | Company, resolved fields, source assertions, override history |
| POST | `/companies/:companyId/assertions/` | Add a sourced fact |
| POST | `/companies/:companyId/assertions/:assertionId/reviews/` | Record a verification/dispute/rejection decision |
| POST | `/companies/:companyId/overrides/` | Pin an eligible assertion for its field |
| POST | `/companies/:companyId/overrides/:overrideId/release/` | Release a pin and recompute the profile |
| GET | `/companies/:companyId/signals/` | Manual signal workspace with all statuses/revisions and current company version |
| POST | `/companies/:companyId/signals/` | Create a sourced manual signal |
| POST | `/companies/:companyId/signals/:signalId/corrections/` | Append an immutable correction/status/source revision |
| GET | `/companies/:companyId/financing/` | Current eligible financing projection; filters `currency`, `roundType`, `minAmount`, `maxAmount`, `from`, `to` |

Mutations require same-origin JSON, a UUID `requestId`, and contributor/admin membership. Child mutations require `expectedVersion` from the current company profile. Reuse the same request ID and identical payload to safely retry; new intent needs a new request ID. A reused ID with different intent or a stale company version returns `409`.

### Create a company

```json
{
  "requestId": "6d824ccb-b381-4167-a611-4fdb0c775431",
  "name": "Example Company",
  "domain": "example.com"
}
```

The API returns the new company including ID/version. Domain normalization removes `www`, scheme and trailing slash; non-root paths, credentials and invalid hosts are rejected. A case-insensitive name or normalized-domain match returns a conflict. To deliberately create a distinct company sharing a name/domain, supply a nonempty `duplicateReason` with a new request ID. The reason is audited.

### Add a fact

```json
{
  "requestId": "577199b1-b0fe-4164-84ab-693fd8b85adc",
  "expectedVersion": 1,
  "field": "description",
  "value": "Builds workflow software for logistics operators.",
  "sourceUrl": "https://example.com/about",
  "sourceTitle": "Company overview",
  "observedAt": "2026-10-24T00:00:00.000Z",
  "claimKind": "reported"
}
```

Supported fields: description, sector, businessModel, headquarters, foundingYear, operatingMarkets. Sector and operatingMarkets accept nonempty string arrays; foundingYear accepts a plausible integer; other values are bounded strings. Observation timestamps must not be in the future. Source URLs are public HTTP/HTTPS references without credentials, not upload/fetch instructions.

All manually entered evidence in this slice is shared with authorized firm members. This is not a licensed-provider storage or entitlement feature; do not ingest restricted provider datasets through it.

Review input adds `reviewStatus` (`unreviewed`, `verified`, `disputed`, `rejected`) and a reason alongside requestId/expectedVersion. Pin input adds field, assertionId and reason. Release input adds a reason. Each mutation returns the new profile/version.

The UI checks duplicates before creation and allows reusing an existing profile. In a profile, use **Add fact** to enter a source and observation date; open **Evidence** to inspect submitted claims or review/pin/release a value. A stale save preserves the draft and offers **Load latest profile** before an explicit resubmission. Network retries retain the same request ID for unchanged intent. Review decisions are audited; the UI shows current review state and pin history, not a separate full audit viewer.

### Manual signals and financing

Apply the current migration journal before using **Signals** in a company profile. Use **Add signal** to record the event, source links, source observation/publication dates, and event-date precision. Choose **Edit signal** to append a correction or change status with a reason; prior revisions remain available. Source-only changes are non-material revisions. Exact duplicates require a distinct-event reason, not a new request ID alone.

Signal writes use `expectedCompanyVersion`; corrections also use `expectedSignalVersion`. Both require a UUID requestId and a full payload snapshot. A successful write returns `{ companyVersion, companyUpdatedAt, signals }`. Loading newer signals refreshes the full fact profile too; pending fact decisions require explicit review if another analyst changed the evidence.

Example financing signal payload (inside `{ requestId, expectedCompanyVersion, payload }`):

```json
{
  "category": "financing",
  "title": "Example Company announces seed financing",
  "summary": "The company reported a seed round led by Example Capital.",
  "eventDate": { "precision": "month", "value": "2026-10" },
  "status": "unreviewed",
  "sources": [{
    "url": "https://example.com/announcements/seed",
    "title": "Company financing announcement",
    "publishedOn": "2026-10-20",
    "observedAt": "2026-10-24T00:00:00.000Z"
  }],
  "financing": {
    "roundType": "seed",
    "amount": "2500000.125",
    "currency": "AUD",
    "investors": ["Example Capital"],
    "valuation": null,
    "valuationKind": null
  }
}
```

Categories: financing, leadership, product, commercial, corporate, risk. Non-financing payloads must have `financing: null`. Event dates accept real `YYYY-MM-DD`, `YYYY-MM`, `YYYY`, or unknown/null values matching their precision; future event dates can describe announced plans. Observations cannot be in the future. Sources are required (1–10); URLs are references only and are never fetched.

Round types: pre_seed, seed, series_a, series_b, series_c, growth, debt, grant, other. Amounts and valuations are nonnegative decimal **strings**, with at most 20 integer and 4 fractional digits; never send JSON floating-point numbers. Currency must be a supported ISO three-letter code when an amount/valuation exists. Valuations require pre_money or post_money classification. Unknown amounts remain null. No sums or currency conversion are inferred.

**Financing history** includes current unreviewed/verified financing revisions only. Disputed/retracted rounds remain in signal history; correcting their status transactionally removes/restores the current financing projection. All amount/type/currency/date filters match the same round. Amount filters require a currency. Date ranges use interval intersection for month/year precision and exclude unknown dates. Signal-timeline category/date filters are local to the loaded manual workspace; financing filters run against the database projection.

Cross-company reassociation, ambiguity/report queues, automated coverage grouping and licensed-source entitlements are not implemented in this slice. For a wrongly associated event, preserve its history rather than silently rewriting company IDs; the reviewed reassociation workflow is planned next.

Verified eligible assertions take precedence, followed by observation date and a stable ID tie-breaker. Distinct eligible values show a conflict. A pin survives new evidence; disputing/rejecting its assertion suspends selection without deleting its history. Review decisions and changes are audited. Unknown fields have null values, not zero/false.

## Verification

Use a dedicated local test database. Set DATABASE_URL and TEST_DATABASE_URL in the command environment; never point tests at production. Tests reject remote TEST_DATABASE_URL hosts and create/drop only randomly named test schemas.

```sh
DATABASE_URL=postgres://localhost:5432/company_intelligence_test \
TEST_DATABASE_URL=postgres://localhost:5432/company_intelligence_test \
pnpm --filter @repo/web exec vitest run src/modules/company-intelligence
```

Without TEST_DATABASE_URL, PostgreSQL integration tests are skipped locally; this is not a complete validation run. CI now provisions PostgreSQL, supplies both URLs, applies migrations, and runs the integration tests as part of the normal test suite. Also run root typecheck, lint and build.

See the [build record](plans/company-intelligence-build.md) for completed checks and deferred implementation.

### Browser verification

```sh
DATABASE_URL=postgres://localhost:5432/company_intelligence_test \
TEST_DATABASE_URL=postgres://localhost:5432/company_intelligence_test \
pnpm --filter @repo/web test:company:e2e
```

The browser suite starts a standalone server bound only to `127.0.0.1:4327`, builds the real UI, and uses the real HTTP handler/application/repository against a randomly named PostgreSQL schema. It refuses a remote test database and drops its fixture schema on graceful shutdown. Its injected fixture sessions exist only in the test harness, which is never imported by production routes. Clerk login/membership provisioning must still be verified separately with a real test account.

The suite now includes profile and signal/financing journeys plus cross-view concurrency and uncertain-response replay. It prefers installed Google Chrome on this Mac; elsewhere install Playwright Chromium with `pnpm --filter @repo/web exec playwright install chromium` first. CI installs Chromium with its required operating-system dependencies.

## Signal reports and company reassociation

The manual review slice adds a company-scoped review workspace. Contributor/admin members can report an incorrect company, duplicate coverage, or unreliable evidence. Reports retain the reported company, signal and revision IDs. Resolving a report requires a later current revision; dismissal requires an explicit reason. The reviewer remains responsible for checking that the correction addresses the report.

Reassociation is a signal operation, distinct from merging company records. Search for the destination, inspect a preview, and confirm with a reason. Commit rechecks both company versions and the signal version. An exact duplicate at the destination requires a separate reason to retain distinct events. It never automatically combines events or their sources.

The transaction removes the old financing projection, changes the current company association, appends a revision with the original payload, rebuilds eligible financing at the destination, and records transfer history plus audit events for both companies. Prior revisions keep the company recorded at the time. Reports remain at the company where they were raised. Shared firm write serialization and request replay apply to these operations too.

Company-scoped endpoints beneath `/api/company-intelligence/companies/:companyId/`:

| Method | Path | Purpose |
|---|---|---|
| GET | `signal-reviews/` | Reports and inbound/outbound transfer history |
| POST | `signals/:signalId/reports/` | Report the expected current signal version |
| POST | `signal-reports/:reportId/resolution/` | Resolve or dismiss an open report with its expected version |
| POST | `signals/:signalId/reassociation-preview/` | Inspect destination, versions, financing effect and duplicate candidate |
| POST | `signals/:signalId/reassociation/` | Confirm the move with reviewed source/target/signal versions |

All writes include a request ID. Preview is read-only but uses the same authenticated, same-origin JSON boundary. Viewers can inspect reviews and transfer history. No provider ambiguity ingestion, automatic resolution, company merge, or downstream notification delivery is implied by this manual workflow.

## Company merge previews and transactional merges

An administrator opens **Merge company** on the source profile, searches for the company to keep, and previews the effects. The surviving record retains its registry name/domain. The retired source remains an alias for matching and navigation. Search returns canonical companies once, including when a query matches a retired name/domain; pagination applies to that canonical result.

`POST /api/company-intelligence/company-merges/preview/` accepts `sourceCompanyId` and `survivorCompanyId`. The result includes both company versions, a SHA-256 state digest, affected record counts, active pin conflicts with their evidence, and conservative signal duplicate candidates. Preview is admin-only and read-only. It uses the same authenticated, same-origin JSON boundary as other requests.

`POST /api/company-intelligence/company-merges/` accepts those IDs plus `requestId`, `expectedSourceVersion`, `expectedSurvivorVersion`, `digest`, `reason`, and `decisions`. Each decision is `{field, overrideId}` for exactly one conflicting pin field; `overrideId: null` releases both pins. Source-only pins remain active. Matching signal candidates require `duplicateReason` acknowledging why their records will remain separate. Matching titles/dates/terms are insufficient proof of event identity, so this slice preserves both signals and financing entries for later reviewed correction rather than automatically combining them.

The transaction rechecks all reviewed state under the shared firm lock, including report changes that do not increment company versions. It releases losing pins, moves source assertions and their pin references, transfers signal heads with new immutable revisions, rebuilds financing, increments both company versions, writes a merge manifest and audits, and creates the redirect. An exception rolls back every effect. An identical retry returns the recorded result even after the source is retired.

| Record | Merge behavior |
|---|---|
| Company registry | Keep both rows; source redirects permanently through any later merge chain |
| Current assertions and pins | Move association to survivor; preserve IDs, values, sources and review status; preserve original association in the manifest |
| Active pin collision | Explicitly choose either pin or release both before foreign-key cascade |
| Signal heads | Move to survivor; keep distinct IDs and append an association revision |
| Signal revisions | Retain original company, payload, evidence and sequence numbers |
| Financing projection | Remove source projection and rebuild at survivor from the new eligible revision |
| Reports, transfer records and audit | Retain historical IDs and read through the canonical company's merged cohort |
| Request outcomes | Retain original request/fingerprint/result for idempotency |
| Earlier redirects | Keep chain and resolve to current survivor; cycles and merges into retired records are rejected |
| Pipeline company references | Keep saved IDs; existing lookup calls `service.profile`, which returns the canonical company and link |

Old company profile pages navigate to the current survivor after authenticated resolution. Old API reads return canonical research. A new write using a retired company ID returns `409` with a canonical company link; callers must load the survivor and review its current version rather than silently applying a stale draft. Historical report resolution follows signal transfers across merged cohorts, including retired destinations.

### Merge reconciliation checklist

Every future company child store must declare whether it moves, keeps historical IDs, or is reconciled separately; join the preview digest, manifest and atomicity tests; invalidate stale previews when it changes; and specify access rules after a merge. Providers, aliases beyond registry name/domain, annotations, licensed-source policies, watchlists, feeds, jobs and outbox publication are not implemented by this manual merge slice. Their future integration must extend the same transaction and tests. No adjacent domain's deal/research rows are rewritten.

### Recovery and rollout

Migration `0011_company_merges` adds manifests/redirects and changes the assertion-to-pin foreign key to cascade association updates. All earlier migrations remain in the journal. Apply it to the intended environment before using this feature. This work applied it only to the dedicated local test database.

There is no automatic unmerge endpoint. The private `intelligence_company_merges` row stores the source/survivor before-state, facts/pins, full signal/revision/financing snapshots, historical report/transfer/audit/redirect references, explicit decisions, generated revision mappings and resulting versions. Operators should preserve the database backup and manifest before attempting recovery. A merge manifest is an operation record, not a replacement for a full backup.

For an incorrect merge, stop affected writes, identify the merge and any later merges/corrections, restore a backup into a disposable database, and compare it with the manifest. Rehearse a recovery plan there before changing shared data. Preserve subsequently authored evidence and immutable histories rather than blindly overwriting them with older snapshots. Review redirect chains, current assertion/pin associations, signal heads/revisions, financing, open reports, adjacent references and idempotency results together. A local manifest reconstruction rehearsal restores original fact associations, pin states, signal heads and financing projections inside a disposable test transaction, verifies the before-state, then deliberately rolls back. It retains redirect and immutable history records and therefore does not constitute complete unmerge. Full operational recovery and re-enabling writes require an operator-reviewed plan; the application deliberately offers no one-click reversal.

## Durable fixture jobs and transactional publication

The administrator's **Refresh jobs** tab is a verification workspace for fixture processing. It does not connect a live provider. An explicit refresh adds clearly labeled sample profile evidence and one sample product event to the selected company. Fixture jobs are disabled by default; existing job/publication history remains readable by administrators.

Company-scoped endpoints under `/api/company-intelligence/companies/:companyId/`:

| Method | Path | Behavior |
|---|---|---|
| GET | `jobs/` | Administrator-only recent jobs, capability results and reference-only publications |
| POST | `jobs/` | Enqueue/coalesce a fixture refresh; requires a request ID and enabled fixture flag |
| POST | `jobs/:jobId/replay/` | Replay failed/cancelled work with `expectedVersion`, `reason` and request ID |

Repeated active refresh requests coalesce under the shared firm lock. Identical request retries return the recorded outcome. A fresh request after success starts a new refresh run, but recorded page outcomes prevent extra assertions or signals. Job history is bounded to recent records in the UI; this is not a full export or audit-search endpoint.

Each job is a persisted refresh run with separate `profile` and `signals` capability results. The `starter_v1` fixture has two pages. A worker claims due work under a firm lock followed by a job lock, increments its attempt, and obtains a new token/deadline. Renew, failure and page commit all verify that the job is still running with the current token and an unexpired lease. A reclaimed or cancelled job cannot accept a stale worker's commit.

Page commit rechecks the requesting member's current firm role and atomically records domain data, deduplication outcome, company version/audit, capability result, checkpoint and publication. A crash before commit leaves none of these changes; a crash afterward resumes at the next checkpoint. Revoked membership cancels the run. Retryable errors use bounded exponential backoff with jitter, up to six claims in a 24-hour attempt window. Terminal failures remain inspectable with safe error codes. Administrator replay is audited, resets the attempt window, and retains successful checkpoints; it does not erase completed capability evidence.

### Local worker commands

Apply migration `0012_durable_company_jobs` before enabling processing. Use the intended database configuration; all implementation verification used only the dedicated local test database and disposable schemas.

Set `COMPANY_FIXTURE_JOBS_ENABLED=true` in the web process to permit the explicit fixture-refresh action. Start a separately configured worker with:

```sh
COMPANY_WORKER_ENABLED=true COMPANY_FIXTURE_JOBS_ENABLED=true pnpm --filter @repo/web company:worker --once
```

Omit `--once` for bounded batches with polling. The command uses the app's existing `.env`/`.env.local` loading and `DATABASE_URL`; it does not require Clerk secrets or provider credentials. `COMPANY_WORKER_ENABLED=true` with fixture processing disabled still consumes internal publications, while leaving fixture jobs queued. Both flags default to `false`.

| Setting | Default | Bounds |
|---|---|---|
| `COMPANY_WORKER_LEASE_MS` | 30000 | 5000–300000 |
| `COMPANY_WORKER_POLL_MS` | 2000 | 100–60000 |
| `COMPANY_WORKER_BATCH_SIZE` | 20 | 1–100 |
| `COMPANY_WORKER_CONCURRENCY` | 1 | 1–4 |

SIGINT/SIGTERM stops new claims after the current page completes. An interrupted unfinished job remains resumable after its lease expires. Infrastructure errors stop the worker with a nonzero exit code; restart it to resume persisted work. Logs contain aggregate outcomes and safe error messages, not private source payloads. This command supplies a local polling entry point; production hosting, supervision, scheduling, backup ownership and deployment secrets remain decision D5. No recurring automation or remote worker was installed.

### Publication ordering and replay

Signal creation/corrections/reassociations and company merges append immutable outbox envelopes inside their existing transactions. A per-firm numeric sequence is incremented in that transaction under the shared firm lock, so a later committed publication cannot overtake an earlier one. Rolled-back changes publish nothing and do not consume a sequence. Serialized sequence values are decimal strings to avoid JavaScript integer precision loss.

Schema version 1 envelopes carry only IDs/references, event type, material-change flag, policy version, correlation ID, recorded company context and sequence/time. They contain no title, summary, source URL, financing terms or evidence text. A merge emits its own event as well as the association revisions for moved signals. Source-only corrections publish with `material=false`. Existing historical records are not backfilled when this migration is applied.

The worker's `intelligence-internal-v1` consumer records a receipt and advances its per-firm watermark atomically in sequence order. Replaying an earlier watermark encounters the same event IDs and cannot duplicate receipts. This proves an internal transactional consumer, not exactly-once delivery to an external service. It sends no notifications. Future monitoring consumers must apply their own current access and subscription rules and use transactional idempotency for their effects.

Merges retain historical outbox references and ingestion outcomes, include durable records in the preview digest/manifest, and cancel queued/running jobs on the retired source. Their leases are cleared and attempts cannot commit afterward. Committed fixture outcomes are found through the canonical company cohort, so a later refresh of the survivor does not repeat them. An administrator can explicitly replay a cancelled job at the survivor when no other refresh is active.

The new tables are `intelligence_jobs`, `intelligence_refresh_capabilities`, `intelligence_ingestion_outcomes`, `intelligence_publication_clock`, `intelligence_outbox`, `intelligence_publication_checkpoints`, and `intelligence_publication_receipts`. Any recovery/reconciliation plan must include these stores: preserve immutable events/outcomes, reconcile checkpoints/receipts together, and invalidate active job leases before resuming processing. Publication consumers must not treat a restored watermark as permission to duplicate their external effects.
