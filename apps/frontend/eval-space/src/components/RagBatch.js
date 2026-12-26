"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";

import { CHUNKING, EMBEDDING_MODELS, RETRIEVERS } from "@/components/CreateIndexDialog";
import { Sources } from "@/components/RagChat";
import { formatSize } from "@/lib/csv";
import {
  cutoffs,
  download,
  evaluateRetrieval,
  judgeAnswers,
  judgeLimit,
  judgingOptions,
  MAX_QUESTIONS,
  readQuestions,
  resultsCsv,
  runQuestion,
  saveRun,
  SOURCES_COLUMN,
} from "@/lib/ragBatch";
import { dashboardHref } from "@/lib/ragRuns";

// RAG Playground, "Run questions": upload a CSV of questions and run them one by one through a saved pipeline (its
// index and synthesizer), then read or download the answers. Three stages on one screen:
// - pick: a drop zone for the CSV ("question" column required; "expected_answer" and "reference_sources" optional;
//   rules in lib/ragBatch.js)
// - ready: what was found, a preview, and Run
// - running / done: progress, each question's answer and sources as it arrives, Stop, and Download results (CSV)
// With reference_sources (where each answer is in the documents), the answers are followed by the retrieval
// evaluation: RAGAS' precision@K and recall@K of the pipeline's retriever (backend /rag/evaluations), shown at the top
// and on each question. Then, unless switched off on the ready stage, the answers are judged by an LLM with DeepEval
// (backend /rag/judgements): relevancy, faithfulness, correctness and more, each score the mean of several judge runs.
// Questions run in order, each in its own session (no shared history). Leaving is only offered when nothing is running.
// Once the answers are in, the run is saved (/rag/runs) and both evaluations save their results into it on the server;
// when everything has finished, a dialog offers the results CSV and the run's evals dashboard.

const PREVIEW_ROWS = 5;
const labelOf = (options, key) => options.find((o) => o.key === key)?.label ?? key;
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
const signInAgain = () => window.location.replace("/signin");
const score = (value) => (value == null ? "–" : value.toFixed(2));
const DEFAULT_K = 5; // the backend's RAG_TOP_K, when no answer came back to show how many passages the pipeline uses
const DEFAULT_RUNS = 3; // judge runs per score, until the backend's default is known

export default function RagBatch({ pipeline, onBack, onChat }) {
  // Opted out of the React Compiler: it reads file.rows / file.name from the branches below while deciding whether to
  // re-render, even before a file is chosen (file is null), and crashes. Nothing here is expensive to re-render.
  "use no memo";
  const id = useId();
  const { name, upload, index, synth } = pipeline;
  const [file, setFile] = useState(null); // { name, size, rows: [{ question, expected, sources }], hasExpected, hasSources }
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [results, setResults] = useState([]); // per row: { status: waiting|running|done|error|skipped, ... }
  const [phase, setPhase] = useState("pick"); // pick | ready | running | evaluating | done
  const [stopping, setStopping] = useState(false);
  // the retrieval evaluation: null (none) | { state: "running", done, total } | { state: "done", ks, k, summary, byRow }
  // | { state: "error", message } | { state: "skipped" } (the run was stopped first)
  const [evaluation, setEvaluation] = useState(null);
  // the LLM judge: on or off, runs per score, its options (/rag/judgements/metrics, or { error }) and the judgement:
  // null | { state: "running", done, total } (judge runs) | { state: "done" | "stopped", metrics, labels, summary, runs,
  // judges, byRow, left } | { state: "error", message } | { state: "skipped" }
  const [judgeOn, setJudgeOn] = useState(true);
  const [judgeRuns, setJudgeRuns] = useState(DEFAULT_RUNS);
  const [judgeOptions, setJudgeOptions] = useState(null);
  const [judgement, setJudgement] = useState(null);
  const [runId, setRunId] = useState(null); // the saved run (its evals dashboard), once the answers are saved
  const [runError, setRunError] = useState(""); // why it couldn't be saved
  const [showDone, setShowDone] = useState(false); // the "Run complete" dialog is open
  const stopRef = useRef(false);
  const goneRef = useRef(false); // the screen was left
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const running = phase === "running" || phase === "evaluating" || phase === "judging";

  // leaving the screen mid-run stops after the current question (and drops a running evaluation or judgement). Set
  // back on mount: in development React mounts, unmounts and mounts again, and the flags would stay "left".
  useEffect(() => {
    stopRef.current = false;
    goneRef.current = false;
    return () => {
      stopRef.current = true;
      goneRef.current = true;
    };
  }, []);

  useEffect(() => {
    judgingOptions()
      .then((options) => {
        setJudgeOptions(options);
        setJudgeRuns(options.default_runs);
      })
      .catch((err) => setJudgeOptions({ error: err.message }));
  }, []);

  // keep the question being answered in view
  const current = results.findIndex((r) => r.status === "running");
  useEffect(() => {
    if (current >= 0) listRef.current?.querySelector(`[data-row="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current]);

  const take = async (picked) => {
    if (!picked || running) return;
    setError("");
    setChecking(true);
    const found = await readQuestions(picked);
    setChecking(false);
    if (inputRef.current) inputRef.current.value = ""; // the same file can be chosen again
    if (found.error) {
      setError(found.error);
      return;
    }
    setFile({ name: picked.name, size: picked.size, rows: found.rows, hasExpected: found.hasExpected, hasSources: found.hasSources });
    setResults([]);
    setEvaluation(null);
    setJudgement(null);
    setRunId(null);
    setRunError("");
    setPhase("ready");
  };

  const update = (i, changes) => setResults((list) => list.map((r, n) => (n === i ? { ...r, ...changes } : r)));

  const run = async () => {
    if (!file || running) return;
    const { rows } = file;
    stopRef.current = false;
    setStopping(false);
    setEvaluation(null);
    setJudgement(null);
    setRunId(null);
    setRunError("");
    setShowDone(false);
    const outcome = rows.map(() => ({ status: "waiting" })); // each row's result, kept here to save the run (state lags)
    setResults(rows.map(() => ({ status: "waiting" })));
    setPhase("running");
    const answers = []; // the replies, by row
    const note = (i, changes) => {
      outcome[i] = { ...outcome[i], ...changes };
      update(i, changes);
    };
    let k = 0; // the most sources any answer came with: how many passages the pipeline gives its answer model
    for (let i = 0; i < rows.length; i++) {
      if (stopRef.current) {
        setResults((list) => list.map((r) => (r.status === "waiting" ? { status: "skipped" } : r)));
        break;
      }
      note(i, { status: "running" });
      try {
        const reply = await runQuestion({ index, synth }, rows[i].question);
        note(i, { status: "done", answer: reply.answer, model: reply.model, sources: reply.sources, timings: reply.timings });
        answers[i] = reply;
        k = Math.max(k, reply.sources.length);
      } catch (err) {
        if (err.status === 401) return signInAgain();
        note(i, { status: "error", error: err.message });
      }
    }
    const stoppedEarly = stopRef.current;
    if (goneRef.current) return;
    let saved = null;
    try {
      saved = await saveRun(pipeline, file.name, rows, outcome);
      setRunId(saved);
    } catch (err) {
      if (err.status === 401) return signInAgain();
      setRunError(err.message); // the results are still here to read and download
    }
    if (file.hasSources) {
      if (stoppedEarly) setEvaluation({ state: "skipped" });
      else await evaluate(k || DEFAULT_K, saved);
    }
    if (judgeOn && !goneRef.current) {
      if (stoppedEarly) setJudgement({ state: "skipped" });
      else await judge(answers, saved);
    }
    setPhase("done");
    setStopping(false);
    if (!goneRef.current) setShowDone(true);
  };

  // RAGAS precision@K and recall@K of the retriever, on the questions that have reference_sources
  const evaluate = async (k, run = runId) => {
    const rows = file.rows.filter((r) => r.sources.length);
    const ks = cutoffs(k);
    setPhase("evaluating");
    setEvaluation({ state: "running", done: 0, total: rows.length });
    try {
      const ev = await evaluateRetrieval(index, rows, ks, {
        runId: run,
        onProgress: ({ done, total }) => setEvaluation({ state: "running", done, total }),
        stopped: () => goneRef.current,
      });
      if (!ev) return setEvaluation({ state: "skipped" });
      if (ev.status !== "done") return setEvaluation({ state: "error", message: ev.error || "The evaluation stopped before it finished." });
      const byRow = new Map(rows.map((row, i) => [row, ev.rows[i]]));
      setEvaluation({ state: "done", ks: ev.ks, k: Math.max(...ev.ks), summary: ev.summary, byRow });
    } catch (err) {
      if (err.status === 401) return signInAgain();
      setEvaluation({ state: "error", message: err.message, k });
    }
  };

  const evaluateAgain = async () => {
    if (running) return;
    stopRef.current = false;
    const k = Math.max(0, ...results.map((r) => r.sources?.length ?? 0));
    await evaluate(k || DEFAULT_K);
    setPhase("done");
  };

  // the LLM judge (DeepEval) on the answered questions, in the file's order; answers: replies { answer, sources } by row
  const judge = async (answers, run = runId) => {
    const answered = file.rows.map((row, i) => ({ row, reply: answers[i] })).filter(({ reply }) => reply?.answer?.trim());
    if (!answered.length) return setJudgement({ state: "error", message: "No question was answered, so there's nothing to judge." });
    const taken = judgeOptions?.metrics ? answered.slice(0, judgeLimit(judgeOptions, judgeRuns)) : answered;
    stopRef.current = false; // Stop now stops the judge
    setStopping(false);
    setPhase("judging");
    setJudgement({ state: "running", done: 0, total: 0 });
    try {
      const j = await judgeAnswers(
        taken.map(({ row, reply }) => ({ number: row.number, question: row.question, answer: reply.answer, contexts: reply.sources.map((s) => s.text), expected: row.expected })),
        {
          runs: judgeRuns,
          label: name,
          runId: run,
          onProgress: ({ done_runs, total_runs }) => setJudgement({ state: "running", done: done_runs, total: total_runs }),
          stopped: () => stopRef.current,
          gone: () => goneRef.current,
        },
      );
      if (!j) return;
      if (j.status === "failed") return setJudgement({ state: "error", message: j.error || "The judge stopped before it finished." });
      setJudgement({
        state: j.status, // done or stopped
        metrics: j.metrics,
        labels: Object.fromEntries((judgeOptions?.metrics ?? []).map((m) => [m.name, m.label])),
        summary: j.summary,
        runs: j.runs,
        judges: j.judge_models,
        progress: j.progress,
        byRow: new Map(taken.map(({ row }, i) => [row, j.rows[i]])),
        left: answered.length - taken.length,
      });
    } catch (err) {
      if (err.status === 401) return signInAgain();
      setJudgement({ state: "error", message: err.message });
    }
  };

  const judgeAgain = async () => {
    if (running) return;
    await judge(results);
    setPhase("done");
    setStopping(false);
  };

  const stop = () => {
    stopRef.current = true;
    setStopping(true);
  };

  const reset = () => {
    setFile(null);
    setResults([]);
    setEvaluation(null);
    setJudgement(null);
    setRunId(null);
    setRunError("");
    setShowDone(false);
    setError("");
    setPhase("pick");
  };

  const done = results.filter((r) => r.status === "done");
  const failed = results.filter((r) => r.status === "error").length;
  const finished = done.length + failed;
  const total = file ? file.rows.length : 0;
  const average = done.length ? done.reduce((sum, r) => sum + r.timings.total_ms, 0) / done.length : 0;
  const saveResults = () => {
    const { rows, hasExpected } = file;
    const judged = judgement?.state === "done" || judgement?.state === "stopped" ? judgement : null;
    download(`${name} - answers.csv`, resultsCsv(rows, results, hasExpected, evaluation?.state === "done" ? evaluation : null, judged));
  };
  const judging = phase === "judging";
  const judgeLimitNow = judgeOptions?.metrics ? judgeLimit(judgeOptions, judgeRuns) : null;

  return (
    <section className="ragchat batch" aria-labelledby={`${id}-title`}>
      <header className="ragchat__head">
        <button type="button" className="btn btn--secondary rag__back" onClick={onBack} disabled={running} title={running ? "Stop the run first" : undefined}>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M12.5 8h-9M7 4.5 3.5 8 7 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Your pipelines
        </button>
        <div className="ragchat__title-wrap">
          <h2 className="ragchat__title" id={`${id}-title`}>Run questions · {name}</h2>
          <p className="ragchat__pipeline">
            <span className="synth__tag ragchat__model" title="Answer model">{synth.model}</span>
            <span className="synth__tag" title="Documents">{upload?.filename}</span>
            <span className="synth__tag" title="Index">
              {labelOf(CHUNKING, index.chunking)} · {labelOf(EMBEDDING_MODELS, index.embedding_model)} · {labelOf(RETRIEVERS, index.retriever)}
            </span>
          </p>
        </div>
        <div className="ragchat__tools">
          <button type="button" className="ragchat__tool batch__to-chat" onClick={onChat} disabled={running} title={running ? "Stop the run first" : undefined}>
            Open chat
          </button>
        </div>
      </header>

      <div className="batch__body">
        {phase === "pick" ? (
          <div className="batch__pick">
            <label
              className={`upload__drop batch__drop${dragging ? " is-dragging" : ""}`}
              htmlFor={`${id}-file`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                take(e.dataTransfer.files?.[0]);
              }}
              aria-busy={checking}
            >
              <span className="upload__drop-icon" aria-hidden="true">
                <svg viewBox="0 0 48 48">
                  <path d="M13 5.5h15.5L37 14v26.5a2 2 0 0 1-2 2H13a2 2 0 0 1-2-2v-33a2 2 0 0 1 2-2z" fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
                  <path d="M28.5 5.5V12a2 2 0 0 0 2 2H37" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
                  <rect x="16" y="20" width="16" height="15" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
                  <path d="M16 25h16M16 30h16M22 20v15" fill="none" stroke="currentColor" strokeWidth="1.8" />
                </svg>
              </span>
              <span className="upload__drop-text">{checking ? "Checking the file…" : "Drag and drop a CSV of questions here"}</span>
              <span className="upload__drop-or" aria-hidden="true">or</span>
              <span className="btn btn--primary btn--sm upload__choose">Choose file</span>
              <span className="upload__drop-hint">CSV, up to 5 MB and {MAX_QUESTIONS} questions</span>
            </label>
            <input ref={inputRef} id={`${id}-file`} className="sr-only" type="file" accept=".csv,text/csv" onChange={(e) => take(e.target.files?.[0])} />
            {error && (
              <p className="upload__error" role="alert">
                {error}
              </p>
            )}
            <div className="batch__rules">
              <p>
                The first row names the columns. A <code>question</code> column is required. An <code>expected_answer</code> column is optional and is
                kept next to each answer in the results.
              </p>
              <p>
                To measure the retriever, add a <code>{SOURCES_COLUMN}</code> column: where each answer is in your documents, as{" "}
                <code>folder/file.pdf#page</code>, or <code>file.pdf</code> for any page, several separated by <code>;</code>. After the answers, RAGAS
                scores the retrieval&apos;s precision and recall against it.
              </p>
              <p>
                Then an LLM judge (DeepEval) scores each answer: relevancy, faithfulness to the passages, answer quality and more, and correctness
                when there&apos;s an <code>expected_answer</code>. Each score is the mean of several judge runs.
              </p>
              <p>
                Each question is answered on its own by <strong>{synth.model}</strong> from <strong>{upload?.filename}</strong>, one after another.
              </p>
            </div>
          </div>
        ) : phase === "ready" ? (
          <div className="batch__ready">
            <div className="batch__file">
              <p className="batch__file-name">{file.name}</p>
              <p className="batch__file-meta">
                {formatSize(file.size)} · {plural(total, "question")}
                {file.hasExpected ? " · with expected answers" : ""}
                {file.hasSources ? ` · ${plural(file.rows.filter((r) => r.sources.length).length, "question")} with reference sources` : ""}
              </p>
            </div>
            <ol className="preview__list batch__preview">
              {file.rows.slice(0, PREVIEW_ROWS).map((r, i) => (
                <li key={i} className="preview__row">
                  <span className="preview__num">{i + 1}</span>
                  <span className="preview__text" title={r.question}>{r.question}</span>
                </li>
              ))}
            </ol>
            {total > PREVIEW_ROWS && <p className="preview__more">+ {total - PREVIEW_ROWS} more</p>}
            <div className="batch__judge-option">
              <label className="batch__judge-toggle">
                <input type="checkbox" checked={judgeOn} onChange={(e) => setJudgeOn(e.target.checked)} />
                <span>
                  <strong>Judge the answers with an LLM</strong> (DeepEval)
                  <small>
                    {judgeOptions?.error
                      ? `The judge's settings couldn't be loaded (${judgeOptions.error}); it will still be tried.`
                      : `${judgeOptions?.default_judge_model ?? "Gemini"} scores relevancy, faithfulness, quality${file.hasExpected ? ", correctness" : ""} and more.` +
                        ` Each score is the mean of ${plural(judgeRuns, "run")}, with the passages shuffled each time.` +
                        (judgeLimitNow && total > judgeLimitNow ? ` The first ${judgeLimitNow} answers are judged.` : "")}
                  </small>
                </span>
              </label>
              {judgeOn && (
                <label className="batch__judge-runs">
                  Runs per score
                  <select value={judgeRuns} onChange={(e) => setJudgeRuns(Number(e.target.value))}>
                    {Array.from({ length: judgeOptions?.max_runs ?? 5 }, (_, n) => n + 1).map((n) => (
                      <option key={n} value={n}>{n}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            <div className="batch__actions">
              <button type="button" className="btn btn--secondary batch__another" onClick={reset}>Choose another file</button>
              <button type="button" className="btn btn--primary rag__continue batch__run" onClick={run}>
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M5 3.5v9l7-4.5z" fill="currentColor" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                </svg>
                Run {plural(total, "question")}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="batch__progress">
              <div className="batch__progress-head">
                <p className="batch__status" role="status">
                  {phase === "evaluating"
                    ? `Measuring retrieval with RAGAS… ${evaluation?.done ?? 0} of ${evaluation?.total ?? 0}`
                    : judging
                    ? stopping
                      ? "Stopping the judge…"
                      : judgement?.total
                      ? `Judging the answers with DeepEval… ${judgement.done} of ${judgement.total} judge runs`
                      : "Starting the judge…"
                    : running
                    ? stopping
                      ? `Stopping after this question… ${finished} of ${total} done`
                      : `Answering ${Math.min(finished + 1, total)} of ${total}…`
                    : `Finished: ${done.length} answered${failed ? `, ${failed} failed` : ""}${finished < total ? `, ${total - finished} not run` : ""}`}
                  {done.length > 0 && <span className="batch__avg"> · {seconds(average)} per answer</span>}
                </p>
                <div className="batch__actions">
                  {running ? (
                    <button type="button" className="btn btn--secondary batch__stop" onClick={stop} disabled={stopping || phase === "evaluating"}>
                      {judging ? "Stop judging" : "Stop"}
                    </button>
                  ) : (
                    <>
                      <button type="button" className="btn btn--secondary batch__another" onClick={reset}>New file</button>
                      <button type="button" className="btn btn--secondary batch__again" onClick={run}>Run again</button>
                      {runId && (
                        <Link className="btn btn--secondary batch__dashboard" href={dashboardHref(runId)}>
                          Eval dashboard
                        </Link>
                      )}
                      <button type="button" className="btn btn--primary rag__continue batch__download" onClick={saveResults}>
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                        Download results
                      </button>
                    </>
                  )}
                </div>
              </div>
              {judging && judgement?.total ? (
                <div className="batch__bar is-judge" role="progressbar" aria-label="Judge runs done" aria-valuemin={0} aria-valuemax={judgement.total} aria-valuenow={judgement.done}>
                  <span style={{ width: `${(judgement.done / judgement.total) * 100}%` }}></span>
                </div>
              ) : (
                <div className="batch__bar" role="progressbar" aria-label="Questions answered" aria-valuemin={0} aria-valuemax={total} aria-valuenow={finished}>
                  <span style={{ width: `${total ? (finished / total) * 100 : 0}%` }}></span>
                </div>
              )}
              {runError && (
                <p className="batch__eval-note is-error" role="alert">
                  This run couldn&apos;t be saved ({runError}), so it has no evals dashboard. Download the results to keep them.
                </p>
              )}
              {evaluation && <RetrievalScores evaluation={evaluation} onRetry={evaluateAgain} busy={running} />}
              {judgement && <JudgeScores judgement={judgement} onRetry={judgeAgain} busy={running} />}
            </div>

            <ol className="batch__rows" ref={listRef}>
              {file.rows.map((row, i) => {
                const r = results[i] ?? { status: "waiting" };
                const scored = evaluation?.state === "done" ? evaluation.byRow.get(row) : null;
                const judged = judgement?.byRow?.get(row);
                return (
                  <li key={i} className={`batch__row is-${r.status}`} data-row={i}>
                    <div className="batch__row-head">
                      <span className="batch__num">{i + 1}</span>
                      <p className="batch__question">{row.question}</p>
                      <span className="batch__chip">
                        {r.status === "running" && <span className="run__spinner" aria-hidden="true"></span>}
                        {{ waiting: "Waiting", running: "Answering…", done: seconds(r.timings?.total_ms ?? 0), error: "Failed", skipped: "Not run" }[r.status]}
                      </span>
                    </div>
                    {row.expected && (
                      <p className="batch__expected">
                        <span>Expected:</span> {row.expected}
                      </p>
                    )}
                    {row.sources.length > 0 && (
                      <p className="batch__expected batch__truth">
                        <span>Reference sources:</span> {row.sources.join("; ")}
                      </p>
                    )}
                    {scored && <RowScores scored={scored} k={evaluation.k} />}
                    {r.status === "done" && <p className="batch__answer">{r.answer}</p>}
                    {r.status === "error" && <p className="batch__error">{r.error}</p>}
                    {r.status === "done" && r.sources?.length > 0 && <Sources sources={r.sources} />}
                    {judged && <RowJudgement judged={judged} judgement={judgement} />}
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>

      {showDone && (
        <RunComplete
          answered={done.length}
          total={total}
          runId={runId}
          onDownload={saveResults}
          onClose={() => setShowDone(false)}
        />
      )}
    </section>
  );
}

// When the run (and its evaluations) has finished: download the results CSV, or open the run's evals dashboard.
function RunComplete({ answered, total, runId, onDownload, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal(); // no close() on cleanup: in development React remounts it, and the
  }, []); // close event would shut it for good
  return (
    <dialog ref={ref} className="dialog rundone" aria-labelledby="rundone-title" onClose={onClose} onCancel={onClose}>
      <span className="rundone__icon" aria-hidden="true">
        <svg viewBox="0 0 16 16"><path d="M3.5 8.5 6.5 11.5 12.5 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </span>
      <h2 className="rundone__title" id="rundone-title">Run complete</h2>
      <p className="rundone__text">
        {answered} of {total} questions answered.{" "}
        {runId ? "Its evaluations are saved: open the dashboard now or any time later." : "It couldn't be saved, so there's no dashboard for it."}
      </p>
      <div className="rundone__actions">
        <button
          type="button"
          className="btn btn--secondary rundone__download"
          onClick={() => {
            onDownload();
            onClose();
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Download results CSV
        </button>
        {runId && (
          <Link className="btn btn--primary rag__continue rundone__dashboard" href={dashboardHref(runId)}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.5 13.5h11M4 11V7.5M7 11V4.5M10 11V8.5M13 11V6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            View eval dashboard
          </Link>
        )}
      </div>
      <button type="button" className="rundone__close" onClick={onClose} aria-label="Close">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
      </button>
    </dialog>
  );
}

// The retriever's precision and recall at K, over the questions with reference sources (the run's summary), with the
// smaller cut-offs beside it; or how far the evaluation got, or why it didn't finish.
function RetrievalScores({ evaluation, onRetry, busy }) {
  if (evaluation.state === "running") return null; // the status line shows the progress
  if (evaluation.state === "skipped") {
    return <p className="batch__eval-note">Retrieval wasn&apos;t measured: the run was stopped before the end.</p>;
  }
  if (evaluation.state === "error") {
    return (
      <div className="batch__eval-note is-error" role="alert">
        <span>Couldn&apos;t measure retrieval: {evaluation.message}</span>
        <button type="button" className="ragchat__tool batch__eval-retry" onClick={onRetry} disabled={busy}>Try again</button>
      </div>
    );
  }
  const { ks, k, summary } = evaluation;
  const head = summary.at_k[k];
  return (
    <section className="batch__eval" aria-label="Retrieval quality">
      <div className="batch__eval-main">
        <div className="batch__metric">
          <span className="batch__metric-label">Precision@{k}</span>
          <span className="batch__metric-value batch__precision">{score(head.precision)}</span>
        </div>
        <div className="batch__metric">
          <span className="batch__metric-label">Recall@{k}</span>
          <span className="batch__metric-value batch__recall">{score(head.recall)}</span>
        </div>
      </div>
      <div className="batch__eval-side">
        <table className="batch__eval-table">
          <thead>
            <tr>
              <th scope="col">K</th>
              <th scope="col">Precision</th>
              <th scope="col">Recall</th>
            </tr>
          </thead>
          <tbody>
            {ks.map((n) => (
              <tr key={n} className={n === k ? "is-k" : undefined}>
                <th scope="row">{n}</th>
                <td>{score(summary.at_k[n].precision)}</td>
                <td>{score(summary.at_k[n].recall)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="batch__eval-meta">
          RAGAS, on {plural(summary.evaluated, "question")} with reference sources
          {summary.failed ? ` (${summary.failed} couldn't be searched)` : ""}. K = the {k} passages each answer gets.
        </p>
      </div>
    </section>
  );
}

// one question's precision and recall at K, and which of its top K passages were in the ground truth
function RowScores({ scored, k }) {
  if (scored.error) return <p className="batch__error">Retrieval not measured: {scored.error}</p>;
  const at = scored.scores?.[k];
  const top = scored.retrieved.slice(0, k);
  return (
    <p className="batch__row-scores">
      <span className="batch__score">Precision@{k} {score(at?.precision)}</span>
      <span className="batch__score">Recall@{k} {score(at?.recall)}</span>
      <span className="batch__hits">
        {top.filter((x) => x.relevant).length} of {top.length} retrieved passages in the reference sources
      </span>
    </p>
  );
}

const metricLabel = (judgement, name) => judgement.labels[name] ?? name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const NOT_APPLICABLE = {
  faithfulness: "needs passages",
  contextual_relevancy: "needs passages",
  contextual_precision: "needs passages and an expected answer",
  contextual_recall: "needs passages and an expected answer",
  correctness: "needs an expected answer",
};

// The LLM judge's scores over the answers judged: the overall score, then each metric's mean (over the questions; each
// question's score being the mean of its runs), how much the runs disagreed, and how many passed; or why it didn't run.
function JudgeScores({ judgement, onRetry, busy }) {
  if (judgement.state === "running") return null; // the status line shows the progress
  if (judgement.state === "skipped") return <p className="batch__eval-note">The answers weren&apos;t judged: the run was stopped before the end.</p>;
  if (judgement.state === "error") {
    return (
      <div className="batch__eval-note is-error" role="alert">
        <span>Couldn&apos;t judge the answers: {judgement.message}</span>
        <button type="button" className="ragchat__tool batch__judge-retry" onClick={onRetry} disabled={busy}>Try again</button>
      </div>
    );
  }
  const { summary, metrics, runs, judges, progress, left } = judgement;
  return (
    <section className="batch__eval batch__judge" aria-label="Answer quality, judged by an LLM">
      <div className="batch__eval-main">
        <div className="batch__metric">
          <span className="batch__metric-label">Judge score</span>
          <span className="batch__metric-value batch__judge-overall">{score(summary.overall)}</span>
        </div>
      </div>
      <div className="batch__eval-side">
        <ul className="batch__judge-grid">
          {metrics.map((m) => {
            const s = summary.metrics[m];
            return (
              <li key={m} className={`batch__judge-tile${s.scored ? "" : " is-na"}`}>
                <span className="batch__judge-tile-name">{metricLabel(judgement, m)}</span>
                {s.scored ? (
                  <>
                    <span className="batch__judge-tile-score">{score(s.mean)}</span>
                    <span
                      className="batch__judge-tile-meta"
                      title={`± how much the judge's runs disagreed (standard deviation, averaged over the questions); the share of questions scoring ${summary.threshold} or more`}
                    >
                      {runs > 1 ? `± ${score(s.avg_stdev)} · ` : ""}
                      {s.pass_rate == null ? "–" : `${Math.round(s.pass_rate * 100)}%`} pass
                    </span>
                  </>
                ) : (
                  <span className="batch__judge-tile-meta batch__judge-na">
                    {s.failed ? "couldn't be scored" : `not scored: ${NOT_APPLICABLE[m] ?? "nothing to judge"}`}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
        <p className="batch__eval-meta">
          DeepEval, judged by {judges.join(", ")}: each score is the mean of {plural(runs, "run")} (passages shuffled each run), on{" "}
          {plural(progress.questions, "answer")}
          {left ? ` (the first ${progress.questions}; ${left} more weren't judged)` : ""}.
          {judgement.state === "stopped" ? ` Stopped early: ${progress.done_runs} of ${progress.total_runs} judge runs done.` : ""}
        </p>
      </div>
    </section>
  );
}

// one answer's judge scores: each metric's mean and spread over its runs, with every run's score and the first reason
function RowJudgement({ judged, judgement }) {
  const scored = judgement.metrics.filter((m) => judged.scores[m]?.mean != null);
  if (!scored.length && !judgement.metrics.some((m) => judged.scores[m]?.error)) return null;
  const average = scored.length ? scored.reduce((sum, m) => sum + judged.scores[m].mean, 0) / scored.length : null;
  return (
    <details className="batch__row-judge">
      <summary>
        Judge scores <span className="batch__score">{score(average)}</span>
        <span className="batch__hits"> average of {plural(scored.length, "metric")}</span>
      </summary>
      <ul className="batch__judge-list">
        {judgement.metrics.map((m) => {
          const r = judged.scores[m];
          if (!r || !r.applicable) return null;
          const reason = r.runs?.find((x) => x.reason)?.reason;
          return (
            <li key={m} className="batch__judge-item">
              <p className="batch__judge-head">
                <span className="batch__judge-name">{metricLabel(judgement, m)}</span>
                {r.mean == null ? (
                  <span className="batch__error">{r.error ?? "Not scored"}</span>
                ) : (
                  <>
                    <span className="batch__score">{score(r.mean)}</span>
                    <span className="batch__hits">
                      {r.scored_runs > 1 ? `± ${score(r.stdev)} · runs ` : "run "}
                      {r.runs.map((x) => (x.score == null ? "failed" : score(x.score))).join(" · ")}
                    </span>
                  </>
                )}
              </p>
              {reason && <p className="batch__judge-reason">{reason}</p>}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
