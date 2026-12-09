"use client";

import { useEffect, useId, useRef, useState } from "react";

import { CHUNKING, EMBEDDING_MODELS, RETRIEVERS } from "@/components/CreateIndexDialog";
import { Sources } from "@/components/RagChat";
import { formatSize } from "@/lib/csv";
import { download, MAX_QUESTIONS, readQuestions, resultsCsv, runQuestion } from "@/lib/ragBatch";

// RAG Playground, "Run questions": upload a CSV of questions and run them one by one through a saved pipeline (its
// index and synthesizer), then read or download the answers. Three stages on one screen:
// - pick: a drop zone for the CSV ("question" column required, "expected_answer" optional; rules in lib/ragBatch.js)
// - ready: what was found, a preview, and Run
// - running / done: progress, each question's answer and sources as it arrives, Stop, and Download results (CSV)
// Questions run in order, each in its own session (no shared history). Leaving is only offered when nothing is running.

const PREVIEW_ROWS = 5;
const labelOf = (options, key) => options.find((o) => o.key === key)?.label ?? key;
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
const signInAgain = () => window.location.replace("/signin");

export default function RagBatch({ pipeline, onBack, onChat }) {
  // Opted out of the React Compiler: it reads file.rows / file.name from the branches below while deciding whether to
  // re-render, even before a file is chosen (file is null), and crashes. Nothing here is expensive to re-render.
  "use no memo";
  const id = useId();
  const { name, upload, index, synth } = pipeline;
  const [file, setFile] = useState(null); // { name, size, rows, hasExpected }
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [results, setResults] = useState([]); // per row: { status: waiting|running|done|error|skipped, ... }
  const [phase, setPhase] = useState("pick"); // pick | ready | running | done
  const [stopping, setStopping] = useState(false);
  const stopRef = useRef(false);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const running = phase === "running";

  // leaving the screen mid-run stops after the current question
  useEffect(() => () => {
    stopRef.current = true;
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
    setFile({ name: picked.name, size: picked.size, rows: found.rows, hasExpected: found.hasExpected });
    setResults([]);
    setPhase("ready");
  };

  const update = (i, changes) => setResults((list) => list.map((r, n) => (n === i ? { ...r, ...changes } : r)));

  const run = async () => {
    if (!file || running) return;
    const { rows } = file;
    stopRef.current = false;
    setStopping(false);
    setResults(rows.map(() => ({ status: "waiting" })));
    setPhase("running");
    for (let i = 0; i < rows.length; i++) {
      if (stopRef.current) {
        setResults((list) => list.map((r) => (r.status === "waiting" ? { status: "skipped" } : r)));
        break;
      }
      update(i, { status: "running" });
      try {
        const reply = await runQuestion({ index, synth }, rows[i].question);
        update(i, { status: "done", answer: reply.answer, model: reply.model, sources: reply.sources, timings: reply.timings });
      } catch (err) {
        if (err.status === 401) return signInAgain();
        update(i, { status: "error", error: err.message });
      }
    }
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
    download(`${name} - answers.csv`, resultsCsv(rows, results, hasExpected));
  };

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
                  {running
                    ? stopping
                      ? `Stopping after this question… ${finished} of ${total} done`
                      : `Answering ${Math.min(finished + 1, total)} of ${total}…`
                    : `Finished: ${done.length} answered${failed ? `, ${failed} failed` : ""}${finished < total ? `, ${total - finished} not run` : ""}`}
                  {done.length > 0 && <span className="batch__avg"> · {seconds(average)} per answer</span>}
                </p>
                <div className="batch__actions">
                  {running ? (
                    <button type="button" className="btn btn--secondary batch__stop" onClick={stop} disabled={stopping}>
                      Stop
                    </button>
                  ) : (
                    <>
                      <button type="button" className="btn btn--secondary batch__another" onClick={reset}>New file</button>
                      <button type="button" className="btn btn--secondary batch__again" onClick={run}>Run again</button>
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
              <div className="batch__bar" role="progressbar" aria-label="Questions answered" aria-valuemin={0} aria-valuemax={total} aria-valuenow={finished}>
                <span style={{ width: `${total ? (finished / total) * 100 : 0}%` }}></span>
              </div>
            </div>

            <ol className="batch__rows" ref={listRef}>
              {file.rows.map((row, i) => {
                const r = results[i] ?? { status: "waiting" };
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
                    {r.status === "done" && <p className="batch__answer">{r.answer}</p>}
                    {r.status === "error" && <p className="batch__error">{r.error}</p>}
                    {r.status === "done" && r.sources?.length > 0 && <Sources sources={r.sources} />}
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>
    </section>
  );
}
