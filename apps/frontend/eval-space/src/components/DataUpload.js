"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

import Toast from "@/components/Toast";
import { authRequest } from "@/lib/auth";
import { checkFile, formatSize } from "@/lib/csv";

// Bring-Your-Own-Data: upload a CSV of questions. Layout: heading, then the drop zone (or, once a file is in,
// its card and a preview of the first questions).
// The file is checked in the browser (a "question" column, at least one question; rules in lib/csv.js), then
// uploaded straight away to this app's own route, /api/datasets, which saves it in Neon Object Storage. A
// notification says whether that worked; a failed upload can be retried.

const PREVIEW_ROWS = 3;

const FileIcon = () => (
  <svg viewBox="0 0 20 20" aria-hidden="true">
    <path d="M5.5 2.75h6l3.75 3.75v10.75H5.5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    <path d="M11.5 2.75V6.5h3.75M8 11h4.5M8 14h4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

// onChange({ questions, key } | null): called once the file is saved in storage (key is where), and with null
// while there's no saved file (none chosen, still uploading, upload failed, or removed)
export default function DataUpload({ onChange }) {
  const id = useId();
  const inputRef = useRef(null);
  const infoRef = useRef(null);
  const [dragging, setDragging] = useState(false);
  const [checking, setChecking] = useState(false);
  // { name, size, questions, blob, upload: "uploading" | "saved" | "failed", key }
  const [file, setFile] = useState(null);
  const [error, setError] = useState("");
  const [tipOpen, setTipOpen] = useState(false);
  const [toast, setToast] = useState(null); // { kind, title, message, action, retry }
  const uploadSeq = useRef(0); // replies from an upload the user has since replaced or removed are ignored
  const closeToast = useCallback(() => setToast(null), []);

  // sends the checked file to this app's /api/datasets route, which stores it in Neon Object Storage
  const upload = async (f) => {
    const seq = ++uploadSeq.current;
    setFile({ ...f, upload: "uploading", key: null });
    onChange?.(null);
    setToast(null);
    const form = new FormData();
    form.append("file", f.blob, f.name);
    try {
      const saved = await authRequest("/api/datasets", { method: "POST", form, base: "" });
      if (seq !== uploadSeq.current) return;
      setFile({ ...f, upload: "saved", key: saved.key });
      onChange?.({ questions: f.questions, key: saved.key });
      setToast({ kind: "success", title: "Dataset uploaded", message: `${f.name} is saved to your storage.` });
    } catch (err) {
      if (seq !== uploadSeq.current) return;
      if (err.status === 401) {
        window.location.replace("/signin");
        return;
      }
      setFile({ ...f, upload: "failed", key: null });
      setToast({ kind: "warning", title: "Upload failed", message: err.message, action: "Retry", retry: f });
    }
  };

  const clearFile = () => {
    uploadSeq.current++;
    setFile(null);
    onChange?.(null);
  };

  // a tapped-open tooltip closes on any tap or click outside it (Safari doesn't focus buttons on tap, so blur
  // alone can't be relied on)
  useEffect(() => {
    if (!tipOpen) return;
    const onDown = (e) => {
      if (!infoRef.current?.contains(e.target)) setTipOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [tipOpen]);

  const take = async (picked) => {
    if (!picked) return;
    setError("");
    setChecking(true);
    try {
      const result = await checkFile(picked);
      if (result.error) {
        clearFile();
        setError(result.error);
      } else {
        upload({ name: picked.name, size: picked.size, questions: result.questions, blob: picked });
      }
    } catch {
      clearFile();
      setError("Couldn't read this file. Check it's a plain-text CSV and try again.");
    } finally {
      setChecking(false);
      if (inputRef.current) inputRef.current.value = ""; // picking the same file again still fires change
    }
  };

  const onDrop = (e) => {
    e.preventDefault();
    setDragging(false);
    take(e.dataTransfer.files?.[0]);
  };

  const tipId = `${id}-tip`;
  const inputId = `${id}-input`;

  return (
    <section className="upload" aria-labelledby={`${id}-title`}>
      <header className="upload__head">
        <h2 id={`${id}-title`} className="upload__title">Upload your questions</h2>
        <span className={`info${tipOpen ? " is-open" : ""}`} ref={infoRef}>
          <button
            className="info__button"
            type="button"
            aria-label="What should the file contain?"
            aria-describedby={tipId}
            aria-expanded={tipOpen}
            onClick={() => setTipOpen((o) => !o)}
            onBlur={() => setTipOpen(false)}
            onKeyDown={(e) => e.key === "Escape" && setTipOpen(false)}
          >
            i
          </button>
          <span className="info__tip" id={tipId} role="tooltip">
            Your file needs one column named <code>question</code>, with one question per row. The first row holds the
            column names. Other columns are ignored.
          </span>
        </span>
      </header>

      <div className="upload__main">
        {file ? (
          <>
            <div className="upload__file" role="status">
              <span className="upload__file-icon">
                <FileIcon />
              </span>
              <span className="upload__file-info">
                <span className="upload__file-name">{file.name}</span>
                <span className="upload__file-meta">
                  {formatSize(file.size)} · {file.questions.length} {file.questions.length === 1 ? "question" : "questions"}
                  <span className={`upload__state is-${file.upload}`}>
                    {file.upload === "uploading" && (
                      <>
                        <span className="upload__spinner" aria-hidden="true"></span>Uploading…
                      </>
                    )}
                    {file.upload === "saved" && "Saved to storage"}
                    {file.upload === "failed" && (
                      <>
                        Not saved{" "}
                        <button type="button" className="upload__retry" onClick={() => upload(file)}>
                          Retry
                        </button>
                      </>
                    )}
                  </span>
                </span>
              </span>
              <label className="upload__replace" htmlFor={inputId}>Replace</label>
              <button className="upload__remove" type="button" onClick={clearFile} aria-label={`Remove ${file.name}`} title="Remove">
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M5.5 5.5l9 9M14.5 5.5l-9 9" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
              </button>
            </div>

            <div className="preview">
              <p className="preview__head">
                Preview
                <span>
                  {Math.min(PREVIEW_ROWS, file.questions.length)} of {file.questions.length}
                </span>
              </p>
              <ol className="preview__list">
                {file.questions.slice(0, PREVIEW_ROWS).map((q, i) => (
                  <li key={i} className="preview__row">
                    <span className="preview__num">{i + 1}</span>
                    <span className="preview__text" title={q}>{q}</span>
                  </li>
                ))}
              </ol>
              {file.questions.length > PREVIEW_ROWS && (
                <p className="preview__more">+ {file.questions.length - PREVIEW_ROWS} more</p>
              )}
            </div>
          </>
        ) : (
          <label
            className={`upload__drop${dragging ? " is-dragging" : ""}`}
            htmlFor={inputId}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            aria-busy={checking}
          >
            {/* a spreadsheet file: a page with a folded corner and a small table on it */}
            <span className="upload__drop-icon" aria-hidden="true">
              <svg viewBox="0 0 48 48">
                <path d="M13 5.5h15.5L37 14v26.5a2 2 0 0 1-2 2H13a2 2 0 0 1-2-2v-33a2 2 0 0 1 2-2z" fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
                <path d="M28.5 5.5V12a2 2 0 0 0 2 2H37" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
                <rect x="16" y="20" width="16" height="15" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
                <path d="M16 25h16M16 30h16M22 20v15" fill="none" stroke="currentColor" strokeWidth="1.8" />
              </svg>
            </span>
            <span className="upload__drop-text">{checking ? "Checking the file…" : "Drag and drop your CSV here"}</span>
            <span className="upload__drop-or" aria-hidden="true">or</span>
            <span className="btn btn--primary btn--sm upload__choose">Choose file</span>
            <span className="upload__drop-hint">CSV, up to 5 MB</span>
          </label>
        )}

        <input
          ref={inputRef}
          id={inputId}
          className="sr-only"
          type="file"
          accept=".csv,text/csv"
          onChange={(e) => take(e.target.files?.[0])}
        />

        {error && (
          <p className="upload__error" role="alert">
            {error}
          </p>
        )}
      </div>
      {toast && (
        <Toast
          kind={toast.kind}
          title={toast.title}
          message={toast.message}
          action={toast.action}
          onAction={() => toast.retry && upload(toast.retry)}
          onClose={closeToast}
        />
      )}
    </section>
  );
}
