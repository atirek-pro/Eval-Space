"use client";

import Link from "next/link";
import { useState } from "react";

import { CHUNKING, DATA_TYPES, EMBEDDING_MODELS, RETRIEVERS } from "@/components/CreateIndexDialog";
import { sharingIndex } from "@/lib/ragPipelines";
import { evalsHref } from "@/lib/ragRuns";

// RAG Playground: the signed-in user's saved pipelines, newest first. Each one can be edited (back into the steps),
// duplicated, played (the chat screen), run on a CSV of questions (the Run questions screen), opened in its eval
// dashboards (the runs of its CSVs) or deleted (after a confirm inside its card). "New pipeline" starts the steps from
// scratch; "Eval dashboards" lists every pipeline's runs.
const labelOf = (options, key) => options.find((o) => o.key === key)?.label ?? key;
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
const dateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });

export default function PipelineList({ pipelines, highlight, notice, onNew, onEdit, onDuplicate, onPlay, onRun, onDelete }) {
  const [confirming, setConfirming] = useState(null); // id of the pipeline asking "Delete this pipeline?"
  const [deleting, setDeleting] = useState(null); // id being deleted
  const [duplicating, setDuplicating] = useState(null); // id being duplicated

  const duplicate = async (p) => {
    setDuplicating(p.id);
    try {
      await onDuplicate(p);
    } finally {
      setDuplicating(null);
    }
  };

  const remove = async (p) => {
    setDeleting(p.id);
    try {
      await onDelete(p);
    } finally {
      setDeleting(null);
      setConfirming(null);
    }
  };

  return (
    <section className="plist" aria-labelledby="plist-title">
      <header className="plist__head">
        <div>
          <h2 className="plist__title" id="plist-title">Your RAG pipelines</h2>
          <p className="plist__lead">
            {plural(pipelines.length, "pipeline")}. Play one to chat with your documents, or build another.
          </p>
        </div>
        <div className="plist__head-actions">
          <Link className="btn btn--secondary plist__evals" href={evalsHref()}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.5 13.5h11M4 11V7.5M7 11V4.5M10 11V8.5M13 11V6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            Eval dashboards
          </Link>
          <button type="button" className="btn btn--primary rag__continue plist__new" onClick={onNew}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            </svg>
            New pipeline
          </button>
        </div>
      </header>

      {notice && (
        <p className="domainrun__notice plist__notice" role="alert">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 1.75 15 14H1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            <path d="M8 6.5v3.25M8 11.75v.25" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
          {notice}
        </p>
      )}

      <ul className="plist__items">
        {pipelines.map((p) => {
          const copying = duplicating === p.id;
          const busy = deleting === p.id || copying;
          const shared = sharingIndex(pipelines, p);
          return (
            <li key={p.id} className={`pcard${p.id === highlight ? " is-new" : ""}${confirming === p.id ? " is-confirming" : ""}`}>
              <div className="pcard__main">
                <h3 className="pcard__name">{p.name}</h3>
                <p className="pcard__meta">
                  {p.upload.filename} · {plural(p.index.documents, "PDF")} · {plural(p.index.chunks, "chunk")} · Updated{" "}
                  <time dateTime={p.updatedAt}>{dateFormat.format(new Date(p.updatedAt))}</time>
                </p>
                <p className="pcard__tags">
                  <span className="synth__tag ragchat__model" title="Answer model">{p.synth.model}</span>
                  <span className="synth__tag" title="Type of data">{labelOf(DATA_TYPES, p.index.data_type)}</span>
                  <span className="synth__tag" title="Chunking">
                    {labelOf(CHUNKING, p.index.chunking)} {p.index.chunk_size} / {p.index.chunk_overlap}
                  </span>
                  <span className="synth__tag" title="Embedding model">{labelOf(EMBEDDING_MODELS, p.index.embedding_model)}</span>
                  <span className="synth__tag" title="Retriever">{labelOf(RETRIEVERS, p.index.retriever)}</span>
                </p>
              </div>
              {confirming === p.id ? (
                <div className="pcard__confirm" role="group" aria-label={`Delete ${p.name}?`}>
                  <p className="pcard__ask">
                    Delete this pipeline?{" "}
                    {shared
                      ? `Its index is kept for ${plural(shared, "other pipeline")}.`
                      : "Its index and files are removed too."}
                  </p>
                  <div className="pcard__actions">
                    <button type="button" className="ragchat__tool pcard__cancel" onClick={() => setConfirming(null)} disabled={busy} autoFocus>
                      Cancel
                    </button>
                    <button type="button" className="btn pcard__confirm-delete" onClick={() => remove(p)} disabled={busy} aria-busy={busy}>
                      {busy && <span className="run__spinner" aria-hidden="true"></span>}
                      {busy ? "Deleting…" : "Delete"}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="pcard__actions">
                  <button type="button" className="ragchat__tool pcard__edit" onClick={() => onEdit(p)} disabled={busy} aria-label={`Edit ${p.name}`}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M10.5 3.2 12.8 5.5 6 12.3 3.4 12.6 3.7 10z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
                    </svg>
                    Edit
                  </button>
                  <button type="button" className="ragchat__tool pcard__duplicate" onClick={() => duplicate(p)} disabled={busy} aria-busy={copying} aria-label={copying ? `Duplicating ${p.name}` : `Duplicate ${p.name}`}>
                    {copying ? (
                      <span className="run__spinner" aria-hidden="true"></span>
                    ) : (
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
                        <path d="M10.5 3.5V3a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
                      </svg>
                    )}
                    {copying ? "Duplicating…" : "Duplicate"}
                  </button>
                  <button type="button" className="btn btn--primary rag__continue pcard__play" onClick={() => onPlay(p)} disabled={busy} aria-label={`Play ${p.name}`}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M5 3.5v9l7-4.5z" fill="currentColor" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                    </svg>
                    Play
                  </button>
                  <button type="button" className="ragchat__tool pcard__run" onClick={() => onRun(p)} disabled={busy} aria-label={`Run questions on ${p.name}`}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M2.5 4.5 3.7 5.7 6 3.4M2.5 10.5l1.2 1.2L6 9.4M8.5 4.5h5M8.5 10.5h5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    Run questions
                  </button>
                  <Link className="ragchat__tool pcard__evals" href={evalsHref(p.id)} aria-label={`Eval dashboard of ${p.name}`}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M2.5 13.5h11M4 11V7.5M7 11V4.5M10 11V8.5M13 11V6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                    </svg>
                    Eval dashboard
                  </Link>
                  <button type="button" className="ragchat__tool pcard__delete" onClick={() => setConfirming(p.id)} disabled={busy} aria-label={`Delete ${p.name}`}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M6.8 7v3.8M9.2 7v3.8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    Delete
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
