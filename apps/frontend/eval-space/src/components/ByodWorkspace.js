"use client";

import { useCallback, useId, useState } from "react";

import DataUpload from "@/components/DataUpload";
import ModelSelector from "@/components/ModelSelector";
import ResultsDialog from "@/components/ResultsDialog";
import Toast from "@/components/Toast";
import { authRequest } from "@/lib/auth";

// Bring-Your-Own-Data: holds what the upload and the model picker report, and runs the comparison.
// Run Comparison works once the dataset is saved in storage and there's at least one model (or "Top 25"). Until
// then it's marked aria-disabled rather than disabled, so hovering or focusing it can still show why: a red
// no-entry cursor and a tooltip.
// Only "Top 25" runs for now: it calls POST /eval/compare/top-models with the stored dataset's key, and the API
// reads the file from storage, asks every model every question, saves a results CSV and returns the answers.
// Picking models by provider isn't built yet, so that only says so.
const LOCKED_MESSAGE = "Please upload your dataset and choose models to run.";

export default function ByodWorkspace() {
  const tipId = useId();
  const [dataset, setDataset] = useState(null); // { questions, key } once saved in storage
  const [selection, setSelection] = useState({ topN: false, models: [] });
  const [running, setRunning] = useState(false);
  const [run, setRun] = useState(null); // the finished comparison, shown in ResultsDialog
  const [toast, setToast] = useState(null);
  const closeToast = useCallback(() => setToast(null), []);

  const ready = Boolean(dataset?.questions?.length) && (selection.topN || selection.models.length > 0);

  const runComparison = async () => {
    if (!ready || running) return;
    if (!selection.topN) {
      setToast({
        kind: "warning",
        title: "Not available yet",
        message: "Running the models you pick isn't in place yet. We're working on it. Tick “Run on the top 25 models” to run a comparison now.",
      });
      return;
    }
    setRunning(true);
    setToast(null);
    try {
      setRun(await authRequest("/eval/compare/top-models", { method: "POST", body: { dataset_key: dataset.key } }));
    } catch (err) {
      if (err.status === 401) {
        window.location.replace("/signin");
        return;
      }
      setToast({ kind: "warning", title: "Comparison failed", message: err.message });
    } finally {
      setRunning(false);
    }
  };

  const locked = !ready || running;

  return (
    <>
      <DataUpload onChange={setDataset} />
      <ModelSelector onChange={setSelection} />
      <div className="run">
        <span className={`run__wrap${ready ? "" : " is-locked"}`}>
          <button
            className={`btn btn--primary run__button${running ? " is-running" : ""}`}
            type="button"
            aria-disabled={locked}
            aria-busy={running}
            aria-describedby={ready ? undefined : tipId}
            onClick={runComparison}
          >
            {running ? (
              <>
                <span className="run__spinner" aria-hidden="true"></span>
                Running comparison…
              </>
            ) : (
              <>
                Run Comparison
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </>
            )}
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
        {running && (
          <p className="run__note" role="status">
            Asking every model every question. This can take a minute.
          </p>
        )}
      </div>

      {run && (
        <ResultsDialog
          run={run}
          onClose={() => setRun(null)}
          onError={(message) => setToast({ kind: "warning", title: "Download failed", message })}
        />
      )}
      {toast && <Toast kind={toast.kind} title={toast.title} message={toast.message} onClose={closeToast} />}
    </>
  );
}
