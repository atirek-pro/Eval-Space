"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { listPipelines } from "@/lib/ragPipelines";
import { dashboardHref, deleteRun, EVALS_PATH, isRunning, listRuns } from "@/lib/ragRuns";

// RAG Playground, "Eval dashboards": every saved run of a CSV of questions through one of the user's pipelines, newest
// first, with its headline numbers. Opening one shows its evals dashboard (EvalDashboard). A pipeline's "Eval
// dashboard" button lands here filtered to that pipeline (?pipeline=<id>); the filter can be changed or cleared.
// While a run is still being evaluated, the list refreshes itself.

const POLL_MS = 4000;
const dateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
const score = (v) => (v == null ? "–" : v.toFixed(2));
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
const signInAgain = () => window.location.replace("/signin");

const STATUS = {
  running: { label: "Evaluating…", tone: "running" },
  stopped: { label: "Stopped early", tone: "warning" },
  failed: { label: "Failed", tone: "critical" },
  interrupted: { label: "Interrupted", tone: "warning" },
};

export default function EvalRuns({ pipelineId: initialPipeline }) {
  const [runs, setRuns] = useState(null); // null: loading
  const [pipelines, setPipelines] = useState([]);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState(initialPipeline || "");
  const [confirming, setConfirming] = useState(null);
  const [deleting, setDeleting] = useState(null);

  useEffect(() => {
    let live = true;
    Promise.all([listRuns(), listPipelines()])
      .then(([r, p]) => {
        if (!live) return;
        setRuns(r);
        setPipelines(p);
      })
      .catch((err) => {
        if (!live) return;
        if (err.status === 401) return signInAgain();
        setError(`Couldn't load your eval runs: ${err.message}`);
        setRuns([]);
      });
    return () => {
      live = false;
    };
  }, []);

  // keep the running ones up to date
  const anyRunning = Boolean(runs?.some(isRunning));
  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => {
      listRuns().then(setRuns, () => {});
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [anyRunning]);

  const choose = (id) => {
    setFilter(id);
    window.history.replaceState(null, "", id ? `${EVALS_PATH}?pipeline=${encodeURIComponent(id)}` : EVALS_PATH);
  };

  const remove = async (run) => {
    setDeleting(run.id);
    try {
      await deleteRun(run.id);
      setRuns((list) => list.filter((r) => r.id !== run.id));
    } catch (err) {
      if (err.status === 401) return signInAgain();
      setError(`Couldn't delete the run: ${err.message}`);
    } finally {
      setDeleting(null);
      setConfirming(null);
    }
  };

  const names = new Map(pipelines.map((p) => [p.id, p.name])); // current names; a run also keeps the one it ran with
  const shown = (runs ?? []).filter((r) => !filter || r.pipeline_id === filter);
  const chosen = pipelines.find((p) => p.id === filter);

  return (
    <div className="rag evals">
      <header className="rag__head">
        <h1 className="rag__title">EVAL DASHBOARDS</h1>
        <Link className="ragchat__tool rag__to-list" href="/dashboard/rag-playground">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M12.5 8h-9M7 4.5 3.5 8 7 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Your pipelines
        </Link>
      </header>

      <section className="plist" aria-labelledby="evals-title">
        <header className="plist__head">
          <div>
            <h2 className="plist__title" id="evals-title">{chosen ? `Runs of ${chosen.name}` : "All your runs"}</h2>
            <p className="plist__lead">
              {runs == null
                ? "Loading…"
                : `${plural(shown.length, "run")} of an uploaded CSV of questions. Open one to see its evals dashboard.`}
            </p>
          </div>
          <label className="evals__filter">
            <span>Pipeline</span>
            <select value={filter} onChange={(e) => choose(e.target.value)}>
              <option value="">All pipelines</option>
              {pipelines.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </label>
        </header>

        {error && (
          <p className="domainrun__notice plist__notice" role="alert">
            {error}
          </p>
        )}

        {runs == null ? (
          <p className="rag__loading" role="status">
            <span className="run__spinner" aria-hidden="true"></span>
            Loading your eval runs…
          </p>
        ) : shown.length === 0 ? (
          <div className="evals__empty">
            <p>{filter ? "This pipeline hasn't been run on a CSV yet." : "No runs yet."}</p>
            <p>
              Open <Link href="/dashboard/rag-playground">your pipelines</Link>, choose <strong>Run questions</strong> and upload a CSV: its
              evals dashboard appears here once it has run.
            </p>
          </div>
        ) : (
          <ul className="plist__items">
            {shown.map((r) => {
              const statuses = [
                ["Retrieval", r.retrieval_status],
                ["Judge", r.judge_status],
              ].filter(([, s]) => STATUS[s]);
              return (
                <li key={r.id} className={`pcard evals__run${confirming === r.id ? " is-confirming" : ""}`}>
                  <Link className="evals__open" href={dashboardHref(r.id)} aria-label={`Open the evals dashboard of ${r.csv_filename} on ${names.get(r.pipeline_id) ?? r.pipeline_name}`}>
                    <div className="pcard__main">
                      <h3 className="pcard__name">
                        {r.csv_filename}
                        <span className="evals__pipeline"> · {names.get(r.pipeline_id) ?? r.pipeline_name}</span>
                      </h3>
                      <p className="pcard__meta">
                        <time dateTime={r.created_at}>{dateFormat.format(new Date(r.created_at))}</time> · {plural(r.question_count, "question")} ·{" "}
                        {r.answer_model}
                      </p>
                      {statuses.length > 0 && (
                        <p className="evals__statuses">
                          {statuses.map(([part, s]) => (
                            <span key={part} className={`evals__status is-${STATUS[s].tone}`}>
                              {s === "running" && <span className="run__spinner" aria-hidden="true"></span>}
                              {part}: {STATUS[s].label}
                            </span>
                          ))}
                        </p>
                      )}
                    </div>
                    <dl className="evals__numbers">
                      <div>
                        <dt>Precision{r.k ? `@${r.k}` : ""}</dt>
                        <dd>{score(r.precision_at_k)}</dd>
                      </div>
                      <div>
                        <dt>Recall{r.k ? `@${r.k}` : ""}</dt>
                        <dd>{score(r.recall_at_k)}</dd>
                      </div>
                      <div>
                        <dt>Judge score</dt>
                        <dd>{score(r.judge_score)}</dd>
                      </div>
                    </dl>
                  </Link>
                  {confirming === r.id ? (
                    <div className="pcard__confirm" role="group" aria-label="Delete this run?">
                      <p className="pcard__ask">Delete this run and its dashboard?</p>
                      <div className="pcard__actions">
                        <button type="button" className="ragchat__tool pcard__cancel" onClick={() => setConfirming(null)} disabled={deleting === r.id} autoFocus>
                          Cancel
                        </button>
                        <button type="button" className="btn pcard__confirm-delete" onClick={() => remove(r)} disabled={deleting === r.id}>
                          {deleting === r.id ? "Deleting…" : "Delete"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="pcard__actions">
                      <button type="button" className="ragchat__tool pcard__delete" onClick={() => setConfirming(r.id)} aria-label={`Delete the run of ${r.csv_filename}`}>
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M6.8 7v3.8M9.2 7v3.8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
