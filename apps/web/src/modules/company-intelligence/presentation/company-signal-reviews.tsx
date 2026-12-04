"use client";

import { type FormEvent, useEffect, useState } from "react";
import type {
  ReassociationPreview,
  ReviewWorkspace,
  SignalReport,
  SignalTransfer,
} from "../domain/signal-review-types";
import type { SignalDetail, SignalWorkspace } from "../domain/signal-types";
import {
  CompanyApiError,
  companyGet,
  companyQuery,
  useCompanyMutation,
} from "./client-api";
import type { CompanyPage } from "./company-directory";

const label = (value: string) => value.replaceAll("_", " ");
const errorMessage = (cause: unknown) =>
  cause instanceof CompanyApiError
    ? cause.message
    : "The request could not be completed. Your details are preserved; try again.";
const recorded = (value: string) =>
  new Date(value).toLocaleString("en-AU", {
    timeZone: "UTC",
    dateStyle: "medium",
    timeStyle: "short",
  });

export function CompanySignalActions({
  companyId,
  detail,
  disabled,
  onChanged,
}: {
  companyId: string;
  detail: SignalDetail;
  disabled: boolean;
  onChanged: (targetCompanyId?: string) => Promise<void>;
}) {
  const [mode, setMode] = useState<"report" | "move" | null>(null);
  const [reportSignalVersion, setReportSignalVersion] = useState(
    detail.signal.version,
  );
  const [kind, setKind] = useState<SignalReport["kind"]>("incorrect_company");
  const [reason, setReason] = useState("");
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<CompanyPage | null>(null);
  const [targetId, setTargetId] = useState("");
  const [preview, setPreview] = useState<ReassociationPreview | null>(null);
  const [duplicateReason, setDuplicateReason] = useState("");
  const [checking, setChecking] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const mutation = useCompanyMutation();
  const base = `companies/${companyId}/signals/${detail.signal.id}/`;
  const pending = disabled || checking || mutation.pending;
  function open(next: "report" | "move") {
    setReportSignalVersion(detail.signal.version);
    setMode(next);
    setReason("");
    setPreview(null);
    setStale(false);
    setMessage("");
    setError("");
    mutation.clearError();
  }
  async function report(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || stale) return;
    const result = await mutation.run(`${base}reports/`, {
      expectedSignalVersion: reportSignalVersion,
      kind,
      reason,
    });
    if (!result.ok) {
      if (result.error.status === 409) setStale(true);
      return;
    }
    setMode(null);
    setMessage(
      "Report recorded for review. The signal remains visible until a correction is made.",
    );
    await onChanged();
  }
  async function reloadReportedSignal() {
    setChecking(true);
    setError("");
    try {
      const workspace = await companyGet<SignalWorkspace>(
        `companies/${companyId}/signals/`,
      );
      const current = workspace.signals.find(
        (item) => item.signal.id === detail.signal.id,
      );
      if (!current) {
        setError(
          "This signal is no longer associated with this company. Check Reports and transfers for its destination.",
        );
        return;
      }
      setReportSignalVersion(current.signal.version);
      setStale(false);
      mutation.clearError();
      setMessage(
        "Latest signal loaded. Your report draft is preserved; review the current signal before submitting again.",
      );
      await onChanged();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setChecking(false);
    }
  }
  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setChecking(true);
    setError("");
    try {
      setMatches(
        await companyGet<CompanyPage>(
          `companies/?${new URLSearchParams({ q: query, limit: "20" })}`,
        ),
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setChecking(false);
    }
  }
  async function inspect() {
    setChecking(true);
    setError("");
    mutation.clearError();
    try {
      setPreview(
        await companyQuery<ReassociationPreview>(
          `${base}reassociation-preview/`,
          { targetCompanyId: targetId },
        ),
      );
      setStale(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setChecking(false);
    }
  }
  async function move(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preview || pending || stale) return;
    const result = await mutation.run<{ targetCompanyId: string }>(
      `${base}reassociation/`,
      {
        targetCompanyId: preview.targetCompany.id,
        expectedCompanyVersion: preview.sourceCompany.version,
        expectedTargetCompanyVersion: preview.targetCompany.version,
        expectedSignalVersion: preview.signalVersion,
        reason,
        ...(duplicateReason.trim() ? { duplicateReason } : {}),
      },
    );
    if (!result.ok) {
      if (result.error.status === 409) setStale(true);
      return;
    }
    setMode(null);
    setMessage("");
    await onChanged(result.value.targetCompanyId);
  }
  return (
    <div className="ci-signal-review-actions">
      <div className="ci-actions">
        <button
          type="button"
          className="ci-secondary"
          disabled={pending}
          onClick={() => open("report")}
        >
          Report signal
        </button>
        <button
          type="button"
          className="ci-secondary"
          disabled={pending}
          onClick={() => open("move")}
        >
          Change company
        </button>
      </div>
      {message && (
        <p className="ci-status" role="status">
          {message}
        </p>
      )}
      {mode && (
        <section
          className="ci-panel ci-review-panel"
          aria-label={
            mode === "report" ? "Report signal" : "Change signal company"
          }
        >
          <h4>
            {mode === "report"
              ? "Report a signal issue"
              : "Change signal company"}
          </h4>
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
              This record changed. Your draft is preserved.{" "}
              {mode === "move"
                ? "Load a new preview and review it before confirming again."
                : "Load the latest signals before submitting this report again."}
            </p>
          )}
          {stale && mode === "report" && (
            <button
              type="button"
              className="ci-secondary"
              disabled={pending}
              onClick={() => void reloadReportedSignal()}
            >
              Load latest report revision
            </button>
          )}
          {mode === "report" ? (
            <form className="ci-form" onSubmit={report}>
              <fieldset disabled={pending || stale}>
                <label>
                  Report type
                  <select
                    value={kind}
                    onChange={(event) =>
                      setKind(event.target.value as SignalReport["kind"])
                    }
                  >
                    <option value="incorrect_company">Incorrect company</option>
                    <option value="duplicate">Duplicate event</option>
                    <option value="unreliable">Unreliable evidence</option>
                  </select>
                </label>
                <label>
                  Report reason
                  <textarea
                    required
                    maxLength={1000}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                  />
                </label>
                <p className="ci-muted">
                  The report records the current signal revision for review.
                  Reporting does not hide or alter the signal.
                </p>
                <button className="ci-primary" type="submit">
                  {mutation.pending ? "Submitting…" : "Submit report"}
                </button>
              </fieldset>
            </form>
          ) : (
            <>
              <p className="ci-muted">
                Choose a company, review the transfer, then record why this
                signal belongs there.
              </p>
              {!preview && (
                <form className="ci-form" onSubmit={search}>
                  <fieldset disabled={pending}>
                    <label>
                      Find destination company
                      <input
                        required
                        value={query}
                        maxLength={200}
                        onChange={(event) => setQuery(event.target.value)}
                      />
                    </label>
                    <button className="ci-secondary" type="submit">
                      {checking ? "Searching…" : "Search companies"}
                    </button>
                  </fieldset>
                </form>
              )}
              {!preview && matches && (
                <div className="ci-form">
                  {matches.companies.filter(
                    (company) => company.id !== companyId,
                  ).length ? (
                    <>
                      <label>
                        Destination company
                        <select
                          value={targetId}
                          disabled={pending}
                          onChange={(event) => setTargetId(event.target.value)}
                        >
                          <option value="">Select a company</option>
                          {matches.companies
                            .filter((company) => company.id !== companyId)
                            .map((company) => (
                              <option key={company.id} value={company.id}>
                                {company.name}
                                {company.domain ? ` · ${company.domain}` : ""}
                              </option>
                            ))}
                        </select>
                      </label>
                      {matches.nextCursor && (
                        <p className="ci-muted">
                          Showing the first matches. Refine the search if your
                          destination is missing.
                        </p>
                      )}
                      <button
                        type="button"
                        className="ci-secondary"
                        disabled={pending || !targetId}
                        onClick={() => void inspect()}
                      >
                        Preview transfer
                      </button>
                    </>
                  ) : (
                    <p>
                      No other companies match. Refine the search or add the
                      company in the directory first.
                    </p>
                  )}
                </div>
              )}
              {preview && (
                <form className="ci-form" onSubmit={move}>
                  <div className="ci-transfer-preview">
                    <h4>{preview.title}</h4>
                    <p>
                      <strong>From:</strong> {preview.sourceCompany.name}
                    </p>
                    <p>
                      <strong>To:</strong> {preview.targetCompany.name}
                    </p>
                    <p className="ci-muted">
                      All earlier revisions and sources are preserved. Both
                      company histories record the transfer.
                      {preview.hasFinancing
                        ? " The financing round moves to the destination company’s history."
                        : ""}
                    </p>
                    {preview.duplicateSignalId && (
                      <p className="ci-warning">
                        A matching event exists at the destination. Review it on
                        the{" "}
                        <a href={`/companies/${preview.targetCompany.id}/`}>
                          destination company
                        </a>{" "}
                        and explain why both events should remain.
                      </p>
                    )}
                  </div>
                  <fieldset disabled={pending || stale}>
                    <label>
                      Company change reason
                      <textarea
                        required
                        maxLength={1000}
                        value={reason}
                        onChange={(event) => setReason(event.target.value)}
                      />
                    </label>
                    {preview.duplicateSignalId && (
                      <label>
                        Separate event reason
                        <textarea
                          required
                          maxLength={1000}
                          value={duplicateReason}
                          onChange={(event) =>
                            setDuplicateReason(event.target.value)
                          }
                        />
                      </label>
                    )}
                    <button className="ci-primary" type="submit">
                      {mutation.pending
                        ? "Moving signal…"
                        : "Confirm company change"}
                    </button>
                  </fieldset>
                  <div className="ci-actions">
                    <button
                      className="ci-secondary"
                      disabled={pending}
                      type="button"
                      onClick={() => void inspect()}
                    >
                      Load new preview
                    </button>
                    <button
                      className="ci-secondary"
                      disabled={pending}
                      type="button"
                      onClick={() => {
                        setPreview(null);
                        setStale(false);
                      }}
                    >
                      Choose another company
                    </button>
                  </div>
                </form>
              )}
            </>
          )}
          <button
            className="ci-secondary"
            type="button"
            disabled={checking || mutation.pending}
            onClick={() => {
              setMode(null);
              mutation.clearError();
            }}
          >
            Cancel {mode === "report" ? "report" : "company change"}
          </button>
        </section>
      )}
    </div>
  );
}

export function CompanySignalReviews({
  companyId,
  canEdit,
  epoch,
  signals,
}: {
  companyId: string;
  canEdit: boolean;
  epoch: number;
  signals: SignalDetail[];
}) {
  const [workspace, setWorkspace] = useState<ReviewWorkspace | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Epoch and reload are explicit refresh triggers after review writes and user-requested reloads.
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    companyGet<ReviewWorkspace>(`companies/${companyId}/signal-reviews/`)
      .then((value) => {
        if (active) setWorkspace(value);
      })
      .catch((cause) => {
        if (active) setError(errorMessage(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [companyId, epoch, reload]);
  return (
    <section
      className="ci-signal-reviews"
      aria-labelledby="signal-reviews-title"
    >
      <div className="ci-heading">
        <div>
          <h3 id="signal-reviews-title">Signal reports and transfers</h3>
          <p className="ci-muted">
            Reports preserve the revision seen by the reporter. Correct or move
            the signal before resolving an issue, or dismiss it with a reason.
          </p>
        </div>
        <button
          className="ci-secondary"
          type="button"
          disabled={loading}
          onClick={() => setReload((value) => value + 1)}
        >
          Reload reviews
        </button>
      </div>
      {loading && <p role="status">Loading signal reviews…</p>}
      {error && (
        <p className="ci-error" role="alert">
          {error} Use Reload reviews to retry.
        </p>
      )}
      {workspace && (
        <>
          <h4>Reports</h4>
          {workspace.reports.length === 0 && (
            <p>No signal reports for this company.</p>
          )}
          {workspace.reports.map((report) => (
            <ReportRow
              key={report.id}
              companyId={companyId}
              report={report}
              detail={signals.find(
                (item) => item.signal.id === report.signalId,
              )}
              transfer={workspace.transfers.find(
                (item) => item.signalId === report.signalId,
              )}
              canEdit={canEdit}
              loading={loading}
              onChanged={() => setReload((value) => value + 1)}
            />
          ))}
          <h4>Company transfer history</h4>
          {workspace.transfers.length === 0 && (
            <p>No signals have moved into or out of this company.</p>
          )}
          {workspace.transfers.map((transfer) => (
            <article className="ci-review-row" key={transfer.id}>
              <h4>{transfer.title}</h4>
              <p>
                <a href={`/companies/${transfer.fromCompanyId}/`}>
                  {transfer.fromCompanyName}
                </a>{" "}
                to{" "}
                <a href={`/companies/${transfer.toCompanyId}/`}>
                  {transfer.toCompanyName}
                </a>
              </p>
              <p>{transfer.reason}</p>
              <p className="ci-meta">
                Recorded {recorded(transfer.createdAt)} UTC
              </p>
            </article>
          ))}
        </>
      )}
    </section>
  );
}

function ReportRow({
  companyId,
  report,
  detail,
  transfer,
  canEdit,
  loading,
  onChanged,
}: {
  companyId: string;
  report: SignalReport;
  transfer?: SignalTransfer;
  detail?: SignalDetail;
  canEdit: boolean;
  loading: boolean;
  onChanged: () => void;
}) {
  const [status, setStatus] = useState<"resolved" | "dismissed">("resolved");
  const [reason, setReason] = useState("");
  const [open, setOpen] = useState(false);
  const mutation = useCompanyMutation();
  const disabled =
    loading || mutation.pending || !canEdit || report.status !== "open";
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const result = await mutation.run(
      `companies/${companyId}/signal-reports/${report.id}/resolution/`,
      { expectedReportVersion: report.version, status, reason },
    );
    if (result.ok) {
      setOpen(false);
      onChanged();
    }
  }
  const revision = detail?.revisions.find(
    (item) => item.id === report.revisionId,
  );
  return (
    <article className="ci-review-row">
      <h4>{report.title}</h4>
      <p>
        {label(report.kind)} · {report.status}
      </p>
      <p>{report.reason}</p>
      <p className="ci-meta">
        Reported {recorded(report.createdAt)} UTC
        {revision ? ` · Revision ${revision.revision}` : ""}
      </p>
      {!detail && transfer && (
        <p className="ci-muted">
          Reported before company transfer.{" "}
          <a href={`/companies/${transfer.toCompanyId}/`}>
            Open {transfer.toCompanyName}
          </a>
        </p>
      )}
      {report.resolutionReason && <p>Decision: {report.resolutionReason}</p>}
      {canEdit && report.status === "open" && (
        <button
          className="ci-secondary"
          type="button"
          disabled={disabled}
          onClick={() => setOpen(!open)}
        >
          {open ? "Cancel decision" : "Review report"}
        </button>
      )}
      {open && (
        <form className="ci-form" onSubmit={save}>
          {mutation.error && (
            <p className="ci-error" role="alert">
              {mutation.error.message} Your decision is preserved. Reload
              reviews if another reviewer changed this report.
            </p>
          )}
          {report.status !== "open" && (
            <p className="ci-warning" role="status">
              Another reviewer has closed this report. Your draft decision is
              preserved for reference.
            </p>
          )}
          <fieldset disabled={disabled}>
            <label>
              Report decision
              <select
                value={status}
                onChange={(event) =>
                  setStatus(event.target.value as "resolved" | "dismissed")
                }
              >
                <option value="resolved">Resolve after correction</option>
                <option value="dismissed">Dismiss report</option>
              </select>
            </label>
            <label>
              Decision reason
              <textarea
                required
                maxLength={1000}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </label>
            <button type="submit" className="ci-primary">
              {mutation.pending ? "Saving decision…" : "Save report decision"}
            </button>
          </fieldset>
        </form>
      )}
    </article>
  );
}
