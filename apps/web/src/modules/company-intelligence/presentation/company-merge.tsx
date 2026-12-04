"use client";

import { type FormEvent, useState } from "react";
import type { MergePreview } from "../domain/merge-types";
import type { Assertion, Company, FactValue, Field } from "../domain/types";
import { companyGet, companyQuery, useCompanyMutation } from "./client-api";

const labels: Record<Field, string> = {
  description: "Description",
  sector: "Sector",
  businessModel: "Business model",
  headquarters: "Headquarters",
  foundingYear: "Founding year",
  operatingMarkets: "Operating markets",
};
const valueText = (value: FactValue | null) =>
  value === null
    ? "Unknown"
    : Array.isArray(value)
      ? value.join(", ")
      : String(value);
const countLabels: Record<keyof MergePreview["counts"], string> = {
  assertions: "Facts",
  overrides: "Pin records",
  signals: "Signals",
  revisions: "Signal revisions",
  financing: "Financing entries",
  reports: "Reports",
  transfers: "Transfer records",
  auditEvents: "Audit events",
  redirects: "Existing redirects",
  jobs: "Refresh jobs",
  ingestionOutcomes: "Recorded ingestion outcomes",
  publications: "Publication records",
};

export function CompanyMerge({
  company,
  disabled = false,
}: {
  company: Company;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Company[] | null>(null);
  const [target, setTarget] = useState<Company | null>(null);
  const [preview, setPreview] = useState<MergePreview | null>(null);
  const [decisions, setDecisions] = useState<Partial<Record<Field, string>>>(
    {},
  );
  const [reason, setReason] = useState("");
  const [duplicateReason, setDuplicateReason] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [mergedInto, setMergedInto] = useState<string | null>(null);
  const mutation = useCompanyMutation();
  const busy = disabled || loading || mutation.pending;

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setLoading(true);
    setError("");
    try {
      const result = await companyGet<{ companies: Company[] }>(
        `companies/?${new URLSearchParams({ q: query, limit: "20" })}`,
      );
      setMatches(result.companies.filter((item) => item.id !== company.id));
    } catch {
      setError(
        "Company search could not be loaded. Your merge draft is preserved; try searching again.",
      );
    } finally {
      setLoading(false);
    }
  }
  async function loadPreview() {
    if (!target || busy) return;
    setLoading(true);
    setError("");
    try {
      const next = await companyQuery<MergePreview>("company-merges/preview/", {
        sourceCompanyId: company.id,
        survivorCompanyId: target.id,
      });
      setPreview(next);
      setDecisions({});
      setStale(false);
      mutation.clearError();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "The merge preview could not be loaded. Try again.",
      );
      setStale(true);
    } finally {
      setLoading(false);
    }
  }
  async function merge(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      busy ||
      stale ||
      !preview ||
      preview.overrideConflicts.some(
        (item) => decisions[item.field] === undefined,
      )
    )
      return;
    const result = await mutation.run<{
      survivorCompanyId: string;
      mergeId: string;
    }>("company-merges/", {
      sourceCompanyId: preview.source.id,
      survivorCompanyId: preview.survivor.id,
      expectedSourceVersion: preview.source.version,
      expectedSurvivorVersion: preview.survivor.version,
      digest: preview.digest,
      reason,
      decisions: preview.overrideConflicts.map((item) => ({
        field: item.field,
        overrideId:
          decisions[item.field] === "release" ? null : decisions[item.field],
      })),
      ...(preview.duplicateSignals.length ? { duplicateReason } : {}),
    });
    if (!result.ok) {
      if (result.error.status === 409) setStale(true);
      return;
    }
    setMergedInto(result.value.survivorCompanyId);
  }
  return (
    <section className="ci-merge" aria-labelledby="company-merge-title">
      <button
        type="button"
        className="ci-secondary"
        disabled={busy || Boolean(mergedInto)}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? "Close company merge" : "Merge company"}
      </button>
      <div hidden={!open} className="ci-panel ci-merge-panel">
        <h2 id="company-merge-title">Merge duplicate company</h2>
        {mergedInto ? (
          <p className="ci-status" role="status">
            Company merged.{" "}
            <a href={`/companies/${mergedInto}/`}>Open surviving company</a>.
            This profile now redirects there.
          </p>
        ) : (
          <>
            <p>
              Merge only records for the same real company. Distinct companies
              should stay separate. This profile will redirect to the surviving
              company, which keeps its name and website.
            </p>
            <form className="ci-form" onSubmit={search}>
              <fieldset disabled={busy}>
                <label>
                  Find surviving company
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    maxLength={200}
                  />
                </label>
                <div className="ci-actions">
                  <button type="submit" className="ci-secondary">
                    {loading ? "Loading…" : "Search companies"}
                  </button>
                </div>
              </fieldset>
            </form>
            {matches && (
              <div className="ci-merge-matches">
                <h3>Choose the company to keep</h3>
                {matches.length === 0 ? (
                  <p>No other companies match. Try another name or website.</p>
                ) : (
                  <ul className="ci-matches">
                    {matches.map((match) => (
                      <li key={match.id}>
                        <span>
                          <strong>{match.name}</strong>
                          <br />
                          {match.domain ?? "Website unknown"}
                        </span>
                        <button
                          type="button"
                          className="ci-secondary"
                          disabled={busy}
                          aria-pressed={target?.id === match.id}
                          onClick={() => {
                            setTarget(match);
                            setPreview(null);
                            setDecisions({});
                            setStale(false);
                            mutation.clearError();
                          }}
                        >
                          {target?.id === match.id
                            ? "Selected"
                            : "Keep this company"}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {target && (
              <div className="ci-merge-target">
                <p>
                  Surviving company: <strong>{target.name}</strong> ·{" "}
                  {target.domain ?? "Website unknown"}
                </p>
                <button
                  type="button"
                  className="ci-secondary"
                  disabled={busy}
                  onClick={loadPreview}
                >
                  {loading
                    ? "Loading preview…"
                    : preview
                      ? "Load fresh merge preview"
                      : "Preview company merge"}
                </button>
              </div>
            )}
            {error && (
              <p className="ci-error" role="alert">
                {error}
              </p>
            )}
            {mutation.error && (
              <p className="ci-error" role="alert">
                {mutation.error.message}
              </p>
            )}
            {stale && (
              <p className="ci-warning" role="alert">
                The merge preview is no longer current. Your reasons are
                preserved. Load a fresh merge preview and review its effects and
                pin choices before confirming.
              </p>
            )}
            {preview && (
              <form className="ci-form" onSubmit={merge}>
                <div className="ci-transfer-preview">
                  <h3>Review merge effects</h3>
                  <p>
                    <strong>{preview.source.name}</strong> (
                    {preview.source.domain ?? "website unknown"}) will merge
                    into <strong>{preview.survivor.name}</strong> (
                    {preview.survivor.domain ?? "website unknown"}).
                  </p>
                  <p>
                    Source records will become available on the surviving
                    profile. Revisions, sources and decision history are
                    retained. Financing entries stay separate; matching signals
                    are not combined. Pending and running source refresh jobs
                    are cancelled; completed outcomes and publication history
                    remain available.
                  </p>
                  <dl className="ci-merge-counts">
                    {Object.entries(preview.counts).map(([key, count]) => (
                      <div key={key}>
                        <dt>{countLabels[key as keyof typeof countLabels]}</dt>
                        <dd>{count}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
                <fieldset disabled={busy || stale}>
                  {preview.overrideConflicts.map((conflict) => (
                    <fieldset
                      key={conflict.field}
                      className="ci-merge-conflict"
                    >
                      <legend>
                        {labels[conflict.field]}: choose the active pin
                      </legend>
                      <div className="ci-pair">
                        <div>
                          <h3>From {preview.source.name}</h3>
                          <p>{valueText(conflict.sourceValue)}</p>
                          <p className="ci-muted">
                            Pin reason: {conflict.source.reason}
                          </p>
                          <PinSource
                            assertion={
                              (
                                conflict as typeof conflict & {
                                  sourceAssertion?: Assertion | null;
                                }
                              ).sourceAssertion
                            }
                          />
                        </div>
                        <div>
                          <h3>From {preview.survivor.name}</h3>
                          <p>{valueText(conflict.survivorValue)}</p>
                          <p className="ci-muted">
                            Pin reason: {conflict.survivor.reason}
                          </p>
                          <PinSource
                            assertion={
                              (
                                conflict as typeof conflict & {
                                  survivorAssertion?: Assertion | null;
                                }
                              ).survivorAssertion
                            }
                          />
                        </div>
                      </div>
                      <label>
                        Pin decision for {labels[conflict.field]}
                        <select
                          required
                          value={decisions[conflict.field] ?? ""}
                          onChange={(event) =>
                            setDecisions({
                              ...decisions,
                              [conflict.field]: event.target.value,
                            })
                          }
                        >
                          <option value="" disabled>
                            Choose a pin decision
                          </option>
                          <option value={conflict.source.id}>
                            Keep pin from {preview.source.name}
                          </option>
                          <option value={conflict.survivor.id}>
                            Keep pin from {preview.survivor.name}
                          </option>
                          <option value="release">
                            Release both pins and use eligible evidence
                          </option>
                        </select>
                      </label>
                    </fieldset>
                  ))}
                  {preview.duplicateSignals.length > 0 && (
                    <div className="ci-merge-duplicates">
                      <h3>Matching signals will stay separate</h3>
                      <ul>
                        {preview.duplicateSignals.map((item) => (
                          <li
                            key={`${item.sourceSignalId}:${item.survivorSignalId}`}
                          >
                            {item.title}
                          </li>
                        ))}
                      </ul>
                      <label>
                        Reason for keeping matching signals separate
                        <textarea
                          required
                          maxLength={1000}
                          value={duplicateReason}
                          onChange={(event) =>
                            setDuplicateReason(event.target.value)
                          }
                        />
                      </label>
                    </div>
                  )}
                  <label>
                    Company merge reason
                    <textarea
                      required
                      maxLength={1000}
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                    />
                  </label>
                  <p className="ci-warning">
                    Confirm that both profiles represent the same company. This
                    merge retires {preview.source.name} and redirects its
                    company links to {preview.survivor.name}.
                  </p>
                  <div className="ci-actions">
                    <button
                      type="submit"
                      className="ci-primary"
                      disabled={preview.overrideConflicts.some(
                        (item) => decisions[item.field] === undefined,
                      )}
                    >
                      {mutation.pending
                        ? "Merging companies…"
                        : "Confirm company merge"}
                    </button>
                  </div>
                </fieldset>
              </form>
            )}
          </>
        )}
      </div>
    </section>
  );
}
function PinSource({ assertion }: { assertion?: Assertion | null }) {
  return assertion ? (
    <p>
      <a href={assertion.sourceUrl} target="_blank" rel="noreferrer">
        {assertion.sourceTitle}
      </a>{" "}
      · {assertion.reviewStatus}
      {assertion.superseded ? " · superseded" : ""}
    </p>
  ) : null;
}
