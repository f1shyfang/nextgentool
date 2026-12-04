"use client";

import { useEffect, useState } from "react";
import type {
  DurableJob,
  JobsWorkspace,
  Publication,
} from "../domain/jobs-types";
import { companyGet, useCompanyMutation } from "./client-api";

const date = (value: string) =>
  `${new Date(value).toLocaleString("en-AU", { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" })} UTC`;
const eventLabels: Record<Publication["type"], string> = {
  "signal.created": "Signal added",
  "signal.corrected": "Signal corrected",
  "signal.reassociated": "Signal company changed",
  "company.merged": "Company merged",
};
const errorLabels: Record<string, string> = {
  transient: "A temporary processing error interrupted this refresh.",
  invalid_fixture: "The fixture data could not be processed.",
  membership_changed: "The requesting member's access changed.",
  company_merged: "This company was merged into another profile.",
};

export function CompanyJobs({ companyId }: { companyId: string }) {
  const [workspace, setWorkspace] = useState<JobsWorkspace | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [stale, setStale] = useState(false);
  const mutation = useCompanyMutation();
  const base = `companies/${companyId}/jobs/`;
  const disabled = loading || mutation.pending;

  useEffect(() => {
    let active = true;
    companyGet<JobsWorkspace>(base)
      .then((value) => {
        if (active) setWorkspace(value);
      })
      .catch(() => {
        if (active)
          setLoadError("Refresh jobs could not be loaded. Try reloading them.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [base]);

  async function reload() {
    setLoading(true);
    setLoadError("");
    try {
      setWorkspace(await companyGet<JobsWorkspace>(base));
      setStale(false);
      mutation.clearError();
    } catch {
      setLoadError(
        "Refresh jobs could not be loaded. Your replay reasons are preserved. Try reloading again.",
      );
    } finally {
      setLoading(false);
    }
  }
  async function queue() {
    if (disabled || !workspace?.enabled) return;
    setNotice("");
    const result = await mutation.run<DurableJob>(base, {});
    if (result.ok) {
      setNotice(
        "Fixture refresh queued. A worker processes it separately; reload jobs to see progress.",
      );
      await reload();
    }
  }
  async function replay(job: DurableJob) {
    if (disabled || stale) return;
    setNotice("");
    const result = await mutation.run<DurableJob>(`${base}${job.id}/replay/`, {
      expectedVersion: job.version,
      reason: reasons[job.id] ?? "",
    });
    if (!result.ok) {
      if (result.error.status === 409) setStale(true);
      return;
    }
    setNotice(
      "Replay queued. Your reason is recorded; reload jobs to see progress.",
    );
    setReasons((current) => ({ ...current, [job.id]: "" }));
    await reload();
  }

  return (
    <section
      className="ci-section ci-jobs"
      aria-labelledby="refresh-jobs-title"
      aria-busy={disabled}
    >
      <div className="ci-heading">
        <div>
          <h2 id="refresh-jobs-title">Refresh jobs</h2>
          <p className="ci-muted">
            Administrator workspace · fixture refreshes only
          </p>
        </div>
        <button
          type="button"
          className="ci-secondary"
          disabled={disabled}
          onClick={reload}
        >
          {loading ? "Loading jobs…" : "Reload jobs"}
        </button>
      </div>
      <p>
        This fixture checks durable processing with two saved pages: profile
        facts and signals. It adds illustrative test evidence to this company.
        Live provider coverage is not connected.
      </p>
      {workspace && !workspace.enabled && (
        <p className="ci-warning">
          Fixture refresh is disabled in this environment. Existing jobs and
          publication records remain available to review.
        </p>
      )}
      <button
        type="button"
        className="ci-primary"
        disabled={disabled || !workspace?.enabled}
        onClick={queue}
      >
        {mutation.pending ? "Submitting…" : "Run fixture refresh"}
      </button>
      {notice && (
        <p className="ci-status" role="status">
          {notice}
        </p>
      )}
      {loadError && (
        <p className="ci-error" role="alert">
          {loadError}
        </p>
      )}
      {mutation.error && (
        <p className="ci-error" role="alert">
          {mutation.error.message}
        </p>
      )}
      {stale && (
        <p className="ci-warning" role="alert">
          This job changed. Reload jobs, review its current state and your
          preserved reason, then submit the replay again.
        </p>
      )}
      {workspace && (
        <>
          <div>
            <h3>Recent refreshes</h3>
            {workspace.jobs.length === 0 && (
              <p className="ci-muted">No refresh jobs yet.</p>
            )}
            <ol className="ci-job-list">
              {workspace.jobs.map((job) => (
                <li className="ci-job-row" key={job.id}>
                  <div className="ci-job-summary">
                    <h4>Fixture refresh · {job.state}</h4>
                    <p className="ci-meta">Requested {date(job.createdAt)}</p>
                  </div>
                  <p>
                    Saved pages: {job.checkpoint} of 2 · Attempts:{" "}
                    {job.attempts}
                  </p>
                  {job.state === "running" && job.leaseUntil && (
                    <p className="ci-meta">
                      Worker lease ends {date(job.leaseUntil)}
                    </p>
                  )}
                  {job.completedAt && (
                    <p className="ci-meta">Finished {date(job.completedAt)}</p>
                  )}
                  {job.lastErrorCode && (
                    <p className="ci-warning">
                      {errorLabels[job.lastErrorCode] ??
                        "Processing stopped. Review the job state before replaying."}
                    </p>
                  )}
                  <ul
                    className="ci-capabilities"
                    aria-label="Refresh capabilities"
                  >
                    {workspace.capabilities
                      .filter((item) => item.jobId === job.id)
                      .map((item) => (
                        <li key={item.capability}>
                          {item.capability === "profile"
                            ? "Profile facts"
                            : "Signals"}
                          : {item.state}
                          {item.completedAt
                            ? ` · ${date(item.completedAt)}`
                            : ""}
                        </li>
                      ))}
                  </ul>
                  {(job.state === "failed" || job.state === "cancelled") && (
                    <form
                      className="ci-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void replay(job);
                      }}
                    >
                      <fieldset
                        disabled={disabled || stale || !workspace.enabled}
                      >
                        <legend>Replay this refresh</legend>
                        <label>
                          Replay reason
                          <textarea
                            required
                            maxLength={1000}
                            value={reasons[job.id] ?? ""}
                            onChange={(event) =>
                              setReasons((current) => ({
                                ...current,
                                [job.id]: event.target.value,
                              }))
                            }
                          />
                        </label>
                        <p className="ci-muted">
                          The refresh resumes from its saved checkpoint. Review
                          the current state before queuing another attempt.
                        </p>
                        <button type="submit" className="ci-secondary">
                          Replay refresh
                        </button>
                      </fieldset>
                    </form>
                  )}
                </li>
              ))}
            </ol>
          </div>
          <div>
            <h3>Recent internal publications</h3>
            <p className="ci-muted">
              Committed signal and merge events, recorded with their changes.
              These records are internal publication history; they do not
              confirm that a notification was sent.
            </p>
            {workspace.publications.length === 0 ? (
              <p className="ci-muted">No publication records yet.</p>
            ) : (
              <ol className="ci-job-list">
                {workspace.publications.map((event) => (
                  <li className="ci-publication-row" key={event.id}>
                    <strong>{eventLabels[event.type]}</strong>
                    <p className="ci-meta">
                      Sequence {event.sequence} · {date(event.createdAt)}
                      {event.material
                        ? " · Material change"
                        : " · Evidence update"}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </>
      )}
    </section>
  );
}
