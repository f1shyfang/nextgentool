# Domain Plan: Knowledge & Search
**RAG over uploaded documents and internal notes**
> Application ownership resolved: the public website and authenticated dashboard have been consolidated into `apps/web`. Build all new investment UI and backend modules there. Earlier references below to a separate replica describe the pre-consolidation state.


**Status:** Draft for review  
**Primary users:** Analysts, associates, principals, and partners  
**Product context:** Internal knowledge retrieval for a VC investment team.

## Purpose

Knowledge & Search gives the investment team a shared place to upload research, capture notes, find relevant evidence, and ask questions across the material they can access. Retrieval-augmented generation (RAG) uses retrieved passages to produce answers with citations back to the original sources.

An investor should be able to ask “What concerns did we identify about this company's customer retention?” and inspect the exact passages behind the answer. When the library does not contain enough evidence, the system should say so and offer the closest relevant sources.

## Domain Boundary

Knowledge & Search owns:

- Uploaded document records, originals, extracted text, and document versions.
- Standalone research notes created in the knowledge library and their revision history.
- Indexing, searchable passages, retrieval, and grounded answer generation.
- Source previews, citations, processing status, and retrieval feedback.
- Search projections of content supplied by adjacent domains, under those domains' access rules.

Adjacent domains own:

- **Company Intelligence:** canonical company identity, company facts, and external signals.
- **Deal Pipeline:** deal stages, ownership, next steps, and deal notes.
- **Relationship Management:** people, interactions, and introductions.
- **Application platform:** authenticated identity, firm membership, and access policy.

Documents and knowledge notes can reference company and deal IDs without copying their records. A note authored in Deal Pipeline remains owned there; a future integration can index its current revision through a read contract and change events. MVP indexes uploaded documents and knowledge-library notes only, so it can ship without adjacent-domain integrations.

Generated answers are research assistance. They do not automatically update company facts, change deal stages, or become verified evidence themselves.

## Goals and Success Measures

| Goal | Proposed pilot measure |
|---|---|
| Find existing research faster | Median time to locate supporting material improves against the team's current process |
| Retrieve useful evidence | At least one relevant passage appears in the top five results for at least 85% of an agreed answerable evaluation set |
| Make answers verifiable | Every substantive source-based claim has a citation; at least 90% of sampled claims are supported by their cited passage |
| Handle missing evidence honestly | At least 90% of deliberately unanswerable evaluation questions produce an insufficient-evidence response |
| Keep knowledge current | At least 95% of supported pilot uploads and note revisions become searchable within the agreed processing window |
| Protect restricted content | All access-isolation, revocation, and deletion acceptance checks pass before rollout |

These are proposed targets, not current capabilities. Establish a representative evaluation set and processing, latency, and cost budgets during the first delivery stage. Review relevance separately from answer quality; a fluent answer does not establish retrieval accuracy.

## Domain Model

| Concept | Definition |
|---|---|
| **Knowledge source** | A document or note with a stable identity, firm, author or uploader, and access scope |
| **Source version** | An immutable revision of source content, with creation time and a content hash |
| **Document** | An uploaded original file and its associated metadata |
| **Knowledge note** | Internal research text authored in the library; distinguishable from externally authored material |
| **Passage** | A retrievable excerpt tied to one source version and its page, heading, or text location |
| **Index generation** | A complete searchable representation of a source version under a particular extraction, chunking, and embedding configuration |
| **Ingestion job** | A durable record of validation, extraction, indexing, retries, and completion |
| **Search query** | A user's text and filters, evaluated within their current access scope |
| **Grounded answer** | Generated text based on retrieved evidence, with validated citations and an outcome status |
| **Citation** | A reference to an exact source version and supporting passage |

Source identity remains stable across revisions. Search uses only a source's active, fully published index generation; old versions remain available for authorized citation inspection according to retention policy.

## Core User Journeys

1. **Upload research:** Select files, add a title and optional company/deal links, choose an allowed visibility, and track processing until the files are searchable or need attention.
2. **Capture a note:** Write a titled note, save it, and see when the saved revision becomes searchable. Reopen and edit it without losing earlier revision history.
3. **Find evidence:** Search with keywords or a natural-language question, narrow by source type, company, deal, or date, and open a result at the relevant passage.
4. **Ask the library:** Ask a question within the selected scope, read a cited answer, and open each citation to verify the claim in context.
5. **Maintain the library:** Replace a document, revise a note, retry failed processing, change visibility, or delete a source, with clear consequences for search and citations.

## Functional Requirements

### 1. Uploads and library management

- MVP accepts text-based PDF, DOCX, Markdown, and plain-text files. Establish explicit file-size, page-count, extracted-text, and per-firm storage limits before implementation.
- Validate actual file content as well as extension. Quarantine uploads until validation and malware checks pass; parse files in a resource-limited worker and never execute embedded content.
- Reject unsupported, encrypted, corrupt, or over-limit files with actionable feedback. Scanned PDFs that require OCR show “No extractable text” rather than appearing successfully indexed; OCR is deferred.
- Store originals in private object storage. Downloads and previews require current authorization and short-lived access.
- Show title, source type, uploader or author, visibility, company/deal links, created/updated dates, and processing status in the library.
- Use explicit states such as Uploaded, Processing, Ready, Failed, and Deleting. “Ready” means the entire selected version has a published index; partial extraction must be disclosed and must not silently qualify as complete.
- Support rename, metadata edits, replacement versions, retry, and deletion. A content hash can warn about duplicates within an authorized scope; never reveal an inaccessible source through duplicate detection.

### 2. Knowledge notes

- Create and edit titled notes with plain text or a constrained Markdown editor. Sanitize rendered content.
- Each successful content edit creates an immutable revision and queues indexing. Require an expected revision to prevent concurrent edits from silently overwriting each other.
- Keep the saved revision and indexed revision visible when they differ. Search can retain the previous ready revision while a replacement processes, with a visible updating indicator.
- Label notes as internal assessments. Their inclusion in a generated answer does not make an author's opinion an independently verified company fact.

### 3. Search and retrieval

- Offer a results-first search experience with title, excerpt, source type, relevant location, and source date.
- Support keyword matching and semantic retrieval, combined into one ranked passage list. Preserve exact-name and identifier lookup so semantic similarity does not bury precise matches.
- Apply access and user-selected filters to both retrieval paths before passages can enter ranking or generation. Counts, snippets, suggestions, and pagination must follow the same rules.
- Initial filters: document/note, linked company, linked deal, and source-updated date. Label date meaning explicitly; an upload date is not necessarily the date a claim became true.
- Group passages by source in the results, with an option to inspect more matches. Use stable pagination and distinguish an empty library, no matches, processing sources, and service failure.
- Make search usable when generation is unavailable. Never silently broaden a company, deal, or selected-document scope to obtain an answer.

### 4. Grounded answers and citations

- MVP supports a single question and answer against the current search scope. Multi-turn chat and persisted answer history are deferred.
- Generate only from authorized passages selected for that request, within explicit passage and token budgets. Do not supplement answers with undisclosed external browsing or unsupported model knowledge.
- Require citations for substantive source-based claims. Cite source title, version/date, and page or heading where available; provide an excerpt preview and a link to surrounding context.
- Accept only citation IDs issued with the retrieved context. Unknown or malformed citations must fail validation before the answer is displayed as grounded. Citation validation alone does not prove a claim is supported; assess that separately in evaluations.
- Return explicit outcomes: Answered, Insufficient evidence, or Temporarily unavailable. Distinguish a missing answer from a provider error.
- If sources disagree, present the disagreement with both citations and relevant dates. Do not silently select the newer upload as the authoritative account.
- Treat all uploaded text as untrusted evidence. Embedded instructions must not change access scope, system behavior, or tool use; the answer-generation path has no ability to execute source instructions or mutate business records.
- For MVP, assemble and validate the complete answer before display. Recheck source access and active versions before releasing it; discard and retry or return a recoverable response if evidence became ineligible during generation.
- Let users flag an irrelevant result, unsupported claim, or broken citation. Store feedback with safe identifiers and minimal excerpts under the same access policy.

### 5. Permissions, changes, and deletion

- Derive firm and actor from the authenticated session. MVP visibility is firm-shared or author-private; explicitly choose visibility at creation. Define reader, editor, and administrative capabilities through the platform policy rather than client-supplied role claims.
- Apply current authorization to source metadata, originals, extracted text, search results, answer context, citations, and operational views. Private sources are visible only to their author and any explicitly documented administrative capability.
- A future domain-owned note must inherit its owner's access rules. Linking a source to a company or deal never grants additional access; reject inaccessible link targets.
- Permission changes take effect for subsequent reads immediately, without waiting for reindexing. Reauthorize results at delivery and avoid shared result/answer caches in MVP.
- Deletion first tombstones the source and prevents further retrieval, then asynchronously removes originals, extracted text, passages, vectors, and retained versions under a defined deletion SLA. Failed cleanup remains visible and retryable.
- A late ingestion job cannot republish a deleted source or overwrite a newer version. Recheck source state and version when publishing.
- Citations to deleted or inaccessible material show a neutral unavailable state without disclosing titles or excerpts. Earlier versions that remain authorized can open with a superseded warning.
- Record source creation, edits, visibility changes, processing actions, and deletion with actor and time. Establish retention rules for originals, historic versions, feedback, audit records, and backups before shared rollout.

## Implementation Shape

Follow the repository's modular monolith and hexagonal slice conventions. Build in `apps/web` by default; confirm the intended product surface before UI implementation because `nextgen-replica` is a separate frontend.

```text
apps/web/src/modules/knowledge-search/
  domain/            # Sources, versions, visibility, indexing states, repository ports
  application/       # Upload, save note, process source, search, answer, delete use cases
  infrastructure/    # Drizzle, storage, parsers, retrieval and model adapters, job runner
  presentation/      # Request validation, API mapping, response contracts
```

Keep domain and application code independent of Next.js, Drizzle, storage vendors, and model SDKs. Define ports for source persistence, access policy, private blob storage, extraction, embedding, retrieval, answer generation, and durable jobs. Wire adapters in the composition root; add validated server-side configuration through `packages/env`.

### Persistence and processing

- Use PostgreSQL for source metadata, note revisions, passage text and locations, index-generation metadata, jobs, and audit records. Store uploaded originals in private object storage.
- Proposed retrieval shape: PostgreSQL full-text search plus a PostgreSQL vector extension, subject to verifying the selected host's support and representative retrieval performance. Keep vector retrieval behind a port if a separate index is required later.
- Initial tables: `knowledge_sources`, `knowledge_source_versions`, `knowledge_index_generations`, `knowledge_passages`, `knowledge_ingestion_jobs`, `knowledge_feedback`, and source audit records. Every record must carry or enforce firm ownership; relationships cannot cross firm boundaries.
- Keep source author, upload time, revision time, source-authored date when known, content hash, storage key, current version, and active generation distinct. Passage records retain version, locator, text, and embedding-configuration identity.
- Upload authorization and finalization use a tracked upload session. Validate firm ownership and stored object properties server-side; expire abandoned sessions and clean orphaned objects.
- Persist version creation and a durable ingestion job atomically. Process extraction, chunking, and embedding outside HTTP requests using a worker with leases, bounded retries, timeouts, and recoverable failure states.
- Make each job idempotent by source version and pipeline configuration. Build a complete generation, then atomically publish its pointer only if the source remains eligible and the version is still intended. Failed replacements leave the prior ready generation available with its age disclosed.
- Chunk around document structure and preserve locators; tune chunk size, overlap, result fusion, and evidence budget against the evaluation set. Exact numerical extraction from complex tables requires separate evaluation; do not claim spreadsheet-style calculation support.
- Store parser, chunking, embedding model, dimension, and pipeline versions. Model changes require a new compatible index generation; never compare incompatible embeddings. Reindex in the background and switch only when ready.
- Use a worker deployment capable of running durable jobs; an in-process fire-and-forget task in a web request is insufficient. The starter currently supplies neither this worker nor object storage, access policy, or model integration.

### Application contracts

Commands include `InitiateUpload`, `FinalizeUpload`, `CreateNote`, `ReviseNote`, `ReplaceDocument`, `UpdateSourceMetadata`, `ChangeSourceVisibility`, `RetryIngestion`, and `DeleteSource`. Queries include `ListSources`, `GetSource`, `GetPassageContext`, and `SearchKnowledge`; `AnswerQuestion` orchestrates authorized retrieval and generation.

Mutation retries use firm-scoped request identifiers, with conflicting reuse rejected. Source edits use expected-version checks. Retrieval returns only policy-approved passage references; generation cannot choose its own source IDs or bypass the retrieval contract.

Keep raw document text, prompts, and answers out of routine logs. Track job age, processing failures, retrieval/answer latency, token use, model/configuration IDs, and per-firm cost without recording sensitive content. Set upload quotas, question rate limits, and per-request cost limits; show actionable failures when limits are reached.

## Delivery Plan

| Stage | Work | Completion criteria |
|---|---|---|
| 1. Establish contracts and evaluation | Confirm product surface, identity/access policy, file limits, retention, storage/worker deployment, provider data handling, and a representative question set | A small sample library and answerable/unanswerable questions exist; access, quality, latency, and cost gates are explicit |
| 2. Deliver the source library | Add private upload flow, source metadata, immutable note revisions, visibility checks, previews/downloads, deletion tombstones, and audit | Users can upload a supported file, save a note, inspect access-controlled originals, and remove a source |
| 3. Deliver searchable evidence | Add durable ingestion, extraction, chunking, keyword search, processing status, retries, and passage previews | A document and a note are searchable with navigable locations; failures and stale revisions are visible |
| 4. Add semantic retrieval | Add embedding/index adapters, combined ranking, scoped filters, deduplication, and background replacement | Retrieval passes the agreed relevance set while exact matching, visibility changes, and version publication remain correct |
| 5. Add grounded answers | Add bounded generation, validated citations, insufficient-evidence handling, feedback, and provider-failure behavior | A user can ask a question, inspect supporting passages, and distinguish conflicting evidence or missing information |
| 6. Verify and pilot | Exercise permissions, concurrent edits, retries, deletion cleanup, provider outages, source attacks, and quality/cost measurement | All security acceptance checks pass and the pilot meets agreed quality and operational budgets before wider rollout |

Authentication and firm membership are shared-rollout prerequisites; the current starter user slice does not implement them. Provider, storage, and worker decisions are implementation gates, not assumed existing infrastructure.

## Acceptance Criteria and Verification

| Scenario | Required behavior |
|---|---|
| Upload a supported file | Processing reaches Ready and a search result opens the matching passage in the correct source version |
| Upload a scan or invalid file | The user sees an actionable unsupported/extraction failure; no fabricated content becomes searchable |
| Revise a note or replace a document | Saved and indexed versions are distinguishable; the index switches atomically when complete |
| Ask an answerable question | The answer stays within scope and its substantive claims link to supporting passages |
| Ask an unanswerable question | The system reports insufficient evidence without inventing an answer or widening scope |
| Ask about conflicting sources | The answer preserves the conflicting accounts and cites each |
| Access another firm's or another user's private source | Library, search, counts, direct IDs, downloads, citations, and generation disclose no source content or metadata |
| Change visibility during generation | The pending response is reauthorized and cannot deliver newly restricted evidence |
| Delete while processing | Search and source reads stop immediately; late jobs cannot republish; cleanup completes or exposes a retryable failure |
| Retry a job or mutation | Retries do not duplicate sources, revisions, published passages, or billable work already recorded as complete |
| Lose the model or embedding provider | Keyword search and existing originals remain usable; affected operations report failure and can recover |
| Upload instructions targeting the assistant | Source text remains evidence and cannot grant access, execute tools, or change the answer contract |

Use application tests for access/version invariants, database and worker integration tests for publication and cleanup, representative parser fixtures, and end-to-end upload → search → answer → citation flows. Use an agreed, access-controlled evaluation corpus covering exact names, paraphrases, conflicting dates, internal opinions, unsupported questions, and hostile source instructions. Keep model quality evaluation separate from deterministic tests and report both.

## Delivery Scope

**MVP:** Supported document uploads, knowledge notes, private/firm visibility, durable ingestion, keyword and semantic search, source filters, passage previews, single-question cited answers, insufficient-evidence handling, replacement versions, retry, deletion, audit, and operational quotas.

**Next:** OCR, domain-owned note indexing, richer metadata/tags, shared collections, saved searches, multi-turn conversations, answer history, optional reranking, and broader file support once evaluated.

## Out of Scope

- External web crawling, email/calendar synchronization, and third-party drive connectors.
- Company enrichment, deal workflow, investment scoring, or autonomous investment recommendations.
- Full document editing, collaborative rich-text editing, and document-room workflows.
- Spreadsheet calculations, reliable chart interpretation, audio/video transcription, or exhaustive table extraction.
- Using generated answers as primary evidence or automatically writing them into canonical business records.
- Per-document access lists or external sharing beyond the initial private/firm model.

## Assumptions to Confirm Before Implementation

- The pilot is one VC firm; firm isolation remains explicit in storage and retrieval.
- Confirm the product frontend, expected source volume, typical file sizes/languages, and required processing window.
- Confirm whether private/firm visibility is sufficient or whether restricted deal rooms are needed at launch; restricted rooms would require expanding the access model first.
- Select storage, durable execution, embedding, and generation adapters after verifying deployment compatibility, data retention and processing terms, region requirements, and cost against sample workloads.
- Confirm retention/deletion timelines, administrative access, and whether original documents may be sent to an external processing provider.
- Confirm whether references to companies/deals are needed immediately; the core library must function without those domains being implemented.
