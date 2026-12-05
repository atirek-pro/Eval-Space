"use client";

import { useEffect, useRef, useState } from "react";

import { authRequest } from "@/lib/auth";

// The finished comparison, in a dialog over the page: a summary, the first rows (question, then one answer
// column per model) and a button that downloads the full results CSV from storage. Uses the browser's own
// <dialog>, so focus stays inside it and Esc closes it.
const PREVIEW_ROWS = 5;

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export default function ResultsDialog({ run, onClose, onError }) {
  const ref = useRef(null);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const download = async () => {
    setDownloading(true);
    try {
      const q = new URLSearchParams({ key: run.result_key, filename: run.result_filename });
      const { url } = await authRequest(`/eval/compare/results/download?${q}`);
      // a signed link straight to the file in storage; it's sent as an attachment, so the page stays put
      const a = document.createElement("a");
      a.href = url;
      a.download = run.result_filename;
      document.body.append(a);
      a.click();
      a.remove();
    } catch (err) {
      if (err.status === 401) {
        window.location.replace("/signin");
        return;
      }
      onError?.(err.message);
    } finally {
      setDownloading(false);
    }
  };

  // close it ourselves, not only through the dialog's close event, which doesn't always arrive
  const close = () => {
    ref.current?.close();
    onClose();
  };

  const { summary } = run;
  const rows = run.results.slice(0, PREVIEW_ROWS);

  return (
    <dialog
      className="results"
      ref={ref}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      aria-labelledby="results-title"
    >
      <header className="results__head">
        <div>
          <h2 className="results__title" id="results-title">Comparison complete</h2>
          <p className="results__summary">
            {plural(summary.questions, "question")} · {plural(summary.models, "model")} · {plural(summary.succeeded, "answer")}
            {summary.failed > 0 && <span className="results__failed"> · {summary.failed} failed</span>} ·{" "}
            {(summary.duration_ms / 1000).toFixed(1)} s
          </p>
        </div>
        <button type="button" className="results__close" onClick={close} aria-label="Close results">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="m4.5 4.5 7 7m0-7-7 7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </header>

      <div className="results__scroll">
        <table className="results__table">
          <thead>
            <tr>
              <th scope="col">Question</th>
              {run.models.map((m) => (
                <th scope="col" key={m}>{m}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                <th scope="row"><span className="results__cell">{row.question}</span></th>
                {row.answers.map((a) => (
                  <td key={a.model} className={a.error ? "is-error" : undefined}>
                    <span className="results__cell" title={a.answer ?? a.error}>
                      {a.answer ?? a.error}
                    </span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <footer className="results__foot">
        <span className="results__count">
          Showing {rows.length} of {plural(run.results.length, "row")}. Download the CSV for all of them.
        </span>
        <button type="button" className="btn btn--primary btn--sm results__download" onClick={download} aria-busy={downloading} disabled={downloading}>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M10 3.5v9M6.5 9 10 12.5 13.5 9M4 14.5v1A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5v-1" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {downloading ? "Preparing…" : "Download CSV"}
        </button>
      </footer>
    </dialog>
  );
}
