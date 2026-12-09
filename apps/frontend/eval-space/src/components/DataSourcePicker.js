"use client";

import { useId, useRef, useState } from "react";

import { formatSize } from "@/lib/csv";

// RAG Playground, step 1: where the documents come from. Two ways in, as tabs: upload a ZIP of documents, or connect
// Google Drive, Azure Blob Storage or AWS S3. UI only for now: the ZIP is checked in the browser (a .zip, not empty, up to
// MAX_ZIP_MB) and reported with onChange(file | null); the connectors report onNotice(message) that they aren't in
// place yet.
export const MAX_ZIP_MB = 100;
const MAX_ZIP_BYTES = MAX_ZIP_MB * 1024 * 1024;

const TABS = [
  { key: "zip", label: "Upload ZIP" },
  { key: "connectors", label: "Connectors" },
];

const CONNECTORS = [
  {
    key: "gdrive",
    name: "Google Drive",
    about: "Pick folders and files from your Drive.",
    logo: (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M17 6h14l14 24H31z" fill="#F4B400" />
        <path d="M17 6 3 30l7 12 14-24z" fill="#0F9D58" />
        <path d="M10 42h28l7-12H17z" fill="#4285F4" />
      </svg>
    ),
  },
  {
    key: "azure",
    name: "Azure Blob Storage",
    about: "Read documents from a storage container.",
    logo: (
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M19.5 6h11L17 42H6.5a2 2 0 0 1-1.9-2.7z" fill="#0A6ED1" />
        <path d="M27.5 18.5 36 42H14.5l13-4.2-7.3-8.5z" fill="#39A0ED" />
        <path d="M30.5 6 43.4 39.3A2 2 0 0 1 41.5 42H36L24 6z" fill="#7CC4FA" />
      </svg>
    ),
  },
  {
    key: "s3",
    name: "AWS S3 Storage",
    about: "Read documents from an S3 bucket.",
    logo: (
      // a storage bucket: open top, tapered sides, two bands
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <path d="M7 12h34l-4.5 27.5c-.3 1.7-6 3-12.5 3s-12.2-1.3-12.5-3z" fill="#E25444" />
        <path d="M24 12h17l-4.5 27.5c-.3 1.7-6 3-12.5 3z" fill="#7B3020" fillOpacity=".35" />
        <ellipse cx="24" cy="12" rx="17" ry="5" fill="#F58536" />
        <path d="M8.6 22c3 1.8 9 3 15.4 3s12.4-1.2 15.4-3M10 31c2.8 1.6 8 2.6 14 2.6S35.2 32.6 38 31" fill="none" stroke="#fff" strokeOpacity=".7" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    ),
  },
];

// The problem with a picked file, or "" when it can be used.
function zipProblem(file) {
  if (!/\.zip$/i.test(file.name)) return "Choose a .zip file.";
  if (file.size === 0) return "That file is empty.";
  if (file.size > MAX_ZIP_BYTES) return `That file is ${formatSize(file.size)}. The limit is ${MAX_ZIP_MB} MB.`;
  return "";
}

export default function DataSourcePicker({ initialZip = null, onChange, onNotice }) {
  const inputRef = useRef(null);
  const id = useId();
  const [tab, setTab] = useState("zip");
  const [zip, setZip] = useState(initialZip); // the picked File (kept when the user comes back from step 2)
  const [problem, setProblem] = useState("");
  const [dragging, setDragging] = useState(false);

  const pickTab = (key) => {
    setTab(key);
    onNotice("");
  };

  // arrow keys move between the tabs, as for any tab list
  const onTabKey = (e) => {
    const i = TABS.findIndex((t) => t.key === tab);
    const next = e.key === "ArrowRight" ? (i + 1) % TABS.length : e.key === "ArrowLeft" ? (i - 1 + TABS.length) % TABS.length : -1;
    if (next < 0) return;
    e.preventDefault();
    pickTab(TABS[next].key);
    document.getElementById(`${id}-tab-${TABS[next].key}`)?.focus();
  };

  const setFile = (file) => {
    setZip(file);
    onChange(file);
  };

  const take = (file) => {
    if (!file) return;
    onNotice("");
    const p = zipProblem(file);
    setProblem(p);
    setFile(p ? null : file);
    if (inputRef.current) inputRef.current.value = "";
  };

  const inputId = `${id}-zip`;

  return (
    <div className="datasource">
      <div className="datasource__tabs" role="tablist" aria-label="Data source" onKeyDown={onTabKey}>
        {TABS.map((t) => (
          <button
            key={t.key}
            id={`${id}-tab-${t.key}`}
            type="button"
            role="tab"
            className="datasource__tab"
            aria-selected={tab === t.key}
            aria-controls={`${id}-panel-${t.key}`}
            tabIndex={tab === t.key ? 0 : -1}
            onClick={() => pickTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "zip" ? (
        // keyed: the site kit's tab script (public/assets/system.js) hides a tab's panel by id when another tab is
        // clicked; a fresh element per tab means React never reuses a panel it has hidden
        <section key="zip" className="datasource__panel" role="tabpanel" id={`${id}-panel-zip`} aria-labelledby={`${id}-tab-zip`}>
          {zip ? (
            <div className="upload__file" role="status">
              <span className="upload__file-icon">
                <ZipIcon />
              </span>
              <span className="upload__file-info">
                <span className="upload__file-name">{zip.name}</span>
                <span className="upload__file-meta">{formatSize(zip.size)} · ZIP archive</span>
              </span>
              <label className="upload__replace" htmlFor={inputId}>Replace</label>
              <button
                className="upload__remove"
                type="button"
                onClick={() => {
                  setFile(null);
                  onNotice("");
                }}
                aria-label={`Remove ${zip.name}`}
                title="Remove"
              >
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M5.5 5.5l9 9M14.5 5.5l-9 9" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          ) : (
            <label
              className={`upload__drop datasource__drop${dragging ? " is-dragging" : ""}`}
              htmlFor={inputId}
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
            >
              <span className="upload__drop-icon" aria-hidden="true">
                <ZipIcon />
              </span>
              <span className="upload__drop-text">Drag and drop a ZIP of your documents</span>
              <span className="upload__drop-or" aria-hidden="true">or</span>
              <span className="btn btn--primary btn--sm upload__choose">Choose file</span>
              <span className="upload__drop-hint">ZIP with PDF, DOCX, TXT or Markdown files, up to {MAX_ZIP_MB} MB</span>
            </label>
          )}
          <input
            ref={inputRef}
            id={inputId}
            className="sr-only"
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            onChange={(e) => take(e.target.files?.[0])}
          />
          {problem && (
            <p className="datasource__problem" role="alert">{problem}</p>
          )}
        </section>
      ) : (
        <section key="connectors" className="datasource__panel" role="tabpanel" id={`${id}-panel-connectors`} aria-labelledby={`${id}-tab-connectors`}>
          <ul className="datasource__connectors">
            {CONNECTORS.map((c) => (
              <li key={c.key} className="connector">
                <span className="connector__logo">{c.logo}</span>
                <span className="connector__info">
                  <span className="connector__name">{c.name}</span>
                  <span className="connector__about">{c.about}</span>
                </span>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm connector__connect"
                  onClick={() => onNotice(`Not available yet: connecting ${c.name} isn't in place. We're working on it.`)}
                >
                  Connect
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

// a zip archive: a page with a zipper down the middle
function ZipIcon() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <path d="M13 5.5h15.5L37 14v26.5a2 2 0 0 1-2 2H13a2 2 0 0 1-2-2v-33a2 2 0 0 1 2-2z" fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M28.5 5.5V12a2 2 0 0 0 2 2H37" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M22 9h4M20 13h4M22 17h4M20 21h4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <rect x="19" y="25" width="8" height="10" rx="2" fill="none" stroke="currentColor" strokeWidth="2" />
      <path d="M21.5 30h3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
