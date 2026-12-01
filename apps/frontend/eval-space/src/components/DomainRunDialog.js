"use client";

import { useEffect, useId, useRef, useState } from "react";

import DataUpload from "@/components/DataUpload";
import { ModelgrepError, RUN_TOP_N, displayName, fetchLeaderboard, formatValue, valueOf } from "@/lib/modelgrep";

// "Run the top 25 <domain> models on your data": upload a questions CSV (saved to storage, same as
// Bring-Your-Own-Data) and see the models it would run on. The run itself isn't built yet: the button says so.
// Uses the browser's own <dialog>, so focus stays inside it and Esc closes it.
const LOCKED_MESSAGE = "Please upload your dataset to run.";

export default function DomainRunDialog({ domain, onClose }) {
  const ref = useRef(null);
  const tipId = useId();
  const [dataset, setDataset] = useState(null);
  const [top, setTop] = useState({ status: "loading", models: [], error: "" });
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState("");
  const main = domain.columns[0];

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    let current = true;
    fetchLeaderboard({ domain: domain.key, limit: RUN_TOP_N })
      .then(({ models }) => current && setTop({ status: "ready", models, error: "" }))
      .catch((err) => {
        if (!current) return;
        setTop({ status: "error", models: [], error: err instanceof ModelgrepError ? err.message : "Something went wrong." });
      });
    return () => {
      current = false;
    };
  }, [domain, attempt]);

  const ready = Boolean(dataset) && top.status === "ready" && top.models.length > 0;

  const run = () => {
    if (!ready) return;
    setNotice(`Not available yet: running the top ${RUN_TOP_N} ${domain.label} models on your data isn't in place. We're working on it.`);
  };

  return (
    <dialog className="results domainrun" ref={ref} onClose={onClose} aria-labelledby="domainrun-title">
      <header className="results__head">
        <div>
          <h2 className="results__title" id="domainrun-title">
            Run the top {RUN_TOP_N} {domain.label} models on your data
          </h2>
          <p className="results__summary">
            Upload a CSV with a <code>question</code> column. Each of these models will answer every question, so you
            can compare them on your own data.
          </p>
        </div>
        <button
          type="button"
          className="results__close"
          onClick={() => {
            // close it ourselves too: the dialog's close event doesn't always arrive
            ref.current?.close();
            onClose();
          }}
          aria-label="Close"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </header>

      <div className="domainrun__body">
        <section className="domainrun__upload" aria-label="Your questions">
          <DataUpload onChange={setDataset} />
        </section>

        <section className="domainrun__models" aria-label={`Top ${RUN_TOP_N} ${domain.label} models`}>
          <h3 className="domainrun__label">
            Top {RUN_TOP_N} for {domain.label}
            <span>ranked by {main.label}</span>
          </h3>
          {top.status === "error" ? (
            <div className="bench__state" role="alert">
              <p>{top.error}</p>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setAttempt((a) => a + 1)}>Try again</button>
            </div>
          ) : (
            <ol className="domainrun__list" aria-busy={top.status === "loading"}>
              {top.status === "loading"
                ? Array.from({ length: 8 }, (_, i) => <li key={i} className="domainrun__skeleton" aria-hidden="true"></li>)
                : top.models.map((m, i) => (
                    <li key={m.id}>
                      <span className="domainrun__rank">{i + 1}</span>
                      <span className="domainrun__name">
                        {displayName(m)}
                        <span>{m.maker}</span>
                      </span>
                      <span className="domainrun__score">{formatValue(valueOf(m, main), main)}</span>
                    </li>
                  ))}
            </ol>
          )}
        </section>
      </div>

      <footer className="domainrun__foot run">
        <span className={`run__wrap${ready ? "" : " is-locked"}`}>
          <button
            className="btn btn--primary run__button"
            type="button"
            aria-disabled={!ready}
            aria-describedby={ready ? undefined : tipId}
            onClick={run}
          >
            Run on top {RUN_TOP_N}
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          {!ready && (
            <span className="run__tip" id={tipId} role="tooltip">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 1.75 15 14H1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                <path d="M8 6.5v3.25M8 11.75v.25" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
              {LOCKED_MESSAGE}
            </span>
          )}
        </span>
        {notice && (
          <p className="domainrun__notice" role="status">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 1.75 15 14H1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
              <path d="M8 6.5v3.25M8 11.75v.25" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            {notice}
          </p>
        )}
      </footer>
    </dialog>
  );
}
