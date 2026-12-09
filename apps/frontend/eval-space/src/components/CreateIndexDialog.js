"use client";

import { Fragment, useEffect, useId, useRef, useState } from "react";

import { authRequest } from "@/lib/auth";

// RAG Playground, step 2: "Create index" asks how to read the documents, how to cut them into chunks, which model
// embeds them, and how to search them, then builds a FAISS index from the uploaded ZIP (POST /rag/index). While it
// builds, the choices and the close buttons are locked (closing would lose the result). Uses the browser's own
// <dialog>, so focus stays inside it and Esc closes it.
// Given `current` (an index) and `submit`, it edits that index instead: it opens with its settings, says what the
// change will do (nothing, a retriever swap, or a rebuild), and hands the new settings to submit().
export const DATA_TYPES = [
  { key: "pdf", label: "Only PDF", about: "The text in your PDFs. The quickest to build." },
  { key: "multimodal", label: "Multimodal PDF", about: "Text plus the tables and images inside your PDFs." },
];

export const RETRIEVERS = [
  { key: "vanilla", label: "Vanilla Retriever", about: "Finds passages closest in meaning." },
  { key: "hybrid", label: "Hybrid Retriever", about: "Keyword and vector search together." },
  { key: "rerank", label: "Retriever with Re-ranking", about: "Re-ranks results to pick the best." },
];

export const EMBEDDING_MODELS = [
  { key: "gemini-embedding-001", label: "Gemini Embedding", about: "Google's model, 768 dimensions." },
  { key: "text-embedding-3-small", label: "OpenAI Embedding 3 Small", about: "Fast, low-cost, 1536 dimensions." },
  { key: "text-embedding-3-large", label: "OpenAI Embedding 3 Large", about: "Most accurate, 3072 dimensions." },
];

// size and overlap are in characters; each strategy starts from its own sensible values, which the user can change
export const CHUNKING = [
  { key: "fixed", label: "Fixed size", about: "Equal pieces with a small overlap.", size: 1000, overlap: 150 },
  { key: "recursive", label: "Recursive", about: "Splits by paragraph, then sentence.", size: 1000, overlap: 200 },
  { key: "semantic", label: "Semantic", about: "New piece where the topic changes.", size: 1500, overlap: 100, sizeLabel: "Max chunk size" },
];
const MIN_CHUNK = 100;
const MAX_CHUNK = 8000;

// what's wrong with the size and overlap the user typed, or "" when they're fine
function chunkProblem(size, overlap) {
  const n = Number(size);
  const o = Number(overlap);
  if (size === "" || !Number.isInteger(n) || n < MIN_CHUNK || n > MAX_CHUNK) return `Chunk size must be a whole number from ${MIN_CHUNK} to ${MAX_CHUNK}.`;
  if (overlap === "" || !Number.isInteger(o) || o < 0) return "Overlap must be a whole number, 0 or more.";
  if (o >= n / 2) return "Overlap must be less than half the chunk size.";
  return "";
}

// the questions, in order; each answer goes in `choices` under its name
const GROUPS = [
  { name: "data-type", legend: "Type of data", options: DATA_TYPES },
  { name: "chunking", legend: "Chunking", options: CHUNKING },
  { name: "embedding", legend: "Embedding model", options: EMBEDDING_MODELS },
  { name: "retriever", legend: "Retriever", options: RETRIEVERS },
];

// the settings an index was built with, in the dialog's terms
const choicesOf = (index) => ({ "data-type": index.data_type, chunking: index.chunking, embedding: index.embedding_model, retriever: index.retriever });
const isDefault = (index) => {
  const strategy = CHUNKING.find((c) => c.key === index.chunking);
  return !strategy || (strategy.size === index.chunk_size && strategy.overlap === index.chunk_overlap);
};

export default function CreateIndexDialog({ uploadKey, fileCount, current, submit, onBuilt, onClose }) {
  const ref = useRef(null);
  const editing = Boolean(current);
  const [choices, setChoices] = useState(() => (editing ? choicesOf(current) : {})); // group name -> picked option key
  const [chunk, setChunk] = useState(() =>
    editing ? { size: String(current.chunk_size), overlap: String(current.chunk_overlap) } : { size: "", overlap: "" },
  ); // as typed (strings)
  const [useDefaults, setUseDefaults] = useState(() => (editing ? isDefault(current) : true)); // keep the strategy's own size and overlap
  const [notice, setNotice] = useState("");
  const [building, setBuilding] = useState(false);
  const strategy = CHUNKING.find((c) => c.key === choices.chunking);
  const problem = strategy ? chunkProblem(chunk.size, chunk.overlap) : "";
  const ready = GROUPS.every((g) => choices[g.name]) && !problem;
  // editing: what submitting would do (the backend decides the same way)
  const reshaped =
    editing &&
    (choices["data-type"] !== current.data_type ||
      choices.chunking !== current.chunking ||
      Number(chunk.size) !== current.chunk_size ||
      Number(chunk.overlap) !== current.chunk_overlap ||
      choices.embedding !== current.embedding_model);
  const change = !editing ? null : reshaped ? "rebuild" : choices.retriever !== current.retriever ? "retriever" : "none";

  const pick = (name, key) => {
    setChoices((c) => ({ ...c, [name]: key }));
    if (name === "chunking") {
      const picked = CHUNKING.find((c) => c.key === key);
      setChunk({ size: String(picked.size), overlap: String(picked.overlap) }); // that strategy's starting values
      setUseDefaults(true);
    }
    setNotice("");
  };

  const toggleDefaults = (on) => {
    setUseDefaults(on);
    if (on && strategy) setChunk({ size: String(strategy.size), overlap: String(strategy.overlap) }); // back to the defaults
    setNotice("");
  };

  // - / + buttons: 50 at a time, from the latest value (so quick clicks all count), within the allowed range
  const stepChunk = (field, by) => {
    const min = field === "size" ? MIN_CHUNK : 0;
    setChunk((c) => ({ ...c, [field]: String(Math.min(MAX_CHUNK, Math.max(min, Math.round(((Number(c[field]) || 0) + by) / 50) * 50))) }));
    setNotice("");
  };

  const setChunkValue = (field, value) => {
    setChunk((c) => ({ ...c, [field]: value }));
    setNotice("");
  };

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const close = () => {
    if (building) return; // the index is being built: stay open until it's done
    // close it ourselves, not only through the dialog's close event, which doesn't always arrive
    ref.current?.close();
    onClose();
  };

  const create = async () => {
    if (!ready || building) return;
    setBuilding(true);
    setNotice("");
    const settings = {
      data_type: choices["data-type"],
      chunking: choices.chunking,
      chunk_size: Number(chunk.size),
      chunk_overlap: Number(chunk.overlap),
      embedding_model: choices.embedding,
      retriever: choices.retriever,
    };
    try {
      const result = editing ? await submit(settings) : await authRequest("/rag/index", { method: "POST", body: { key: uploadKey, ...settings } });
      onBuilt(result); // the parent closes the dialog (unmounts it)
    } catch (err) {
      if (err.status === 401) {
        window.location.replace("/signin");
        return;
      }
      setNotice(`Couldn't ${editing ? "update" : "create"} the index: ${err.message}`);
      setBuilding(false);
    }
  };

  return (
    <dialog
      className="results indexdlg"
      ref={ref}
      // the browser can force it shut (e.g. Esc pressed twice); while building, open it again so the result isn't lost
      onClose={() => (building ? ref.current?.showModal() : onClose())}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      aria-labelledby="indexdlg-title"
      aria-busy={building}
    >
      <header className="results__head">
        <div>
          <h2 className="results__title" id="indexdlg-title">{editing ? "Edit index" : "Create index"}</h2>
          <p className="results__summary">
            {editing
              ? "Change any setting. The index is only rebuilt when the data type, chunking or embedding model changes."
              : `Choose how to read, split, embed and search your ${fileCount} ${fileCount === 1 ? "file" : "files"}.`}
          </p>
        </div>
        <button type="button" className="results__close" onClick={close} disabled={building} aria-label="Close">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </header>

      <fieldset className="indexdlg__body" disabled={building}>
        {GROUPS.map((g) => (
          <Fragment key={g.name}>
            <Choice legend={g.legend} name={g.name} options={g.options} value={choices[g.name] ?? ""} onChange={(v) => pick(g.name, v)} />
            {g.name === "chunking" && <ChunkSettings strategy={strategy} chunk={chunk} problem={problem} onChange={setChunkValue} onStep={stepChunk} useDefaults={useDefaults} onUseDefaults={toggleDefaults} />}
          </Fragment>
        ))}
      </fieldset>

      <footer className="indexdlg__foot">
        {notice ? (
          <p className="domainrun__notice" role="status">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 1.75 15 14H1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
              <path d="M8 6.5v3.25M8 11.75v.25" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            {notice}
          </p>
        ) : (
          <span className="rag__hint" role="status">
            {building
              ? change === "retriever" || change === "none"
                ? "Updating the index…"
                : "Reading and embedding your documents. This can take a few minutes."
              : !ready
                ? problem || "Choose an option in each section."
                : change === "none"
                  ? "Nothing changed: the index stays as it is."
                  : change === "retriever"
                    ? "Only the retriever changed: no rebuild needed."
                    : change === "rebuild"
                      ? "The index will be rebuilt with these settings."
                      : "Ready to build."}
          </span>
        )}
        <div className="indexdlg__actions">
          <button type="button" className="btn btn--secondary indexdlg__cancel" onClick={close} disabled={building}>Cancel</button>
          <button
            type="button"
            className={`btn btn--primary rag__continue${building ? " is-uploading" : ""}`}
            disabled={!ready || building}
            aria-busy={building}
            onClick={create}
          >
            {building ? (
              <>
                <span className="run__spinner" aria-hidden="true"></span>
                {change === "rebuild" ? "Rebuilding index…" : editing ? "Updating…" : "Building index…"}
              </>
            ) : change === "rebuild" ? (
              "Rebuild index"
            ) : editing ? (
              "Update index"
            ) : (
              "Create index"
            )}
          </button>
        </div>
      </footer>
    </dialog>
  );
}

// one question as a segmented control: the options side by side in one bar, and a line under it describing the one
// picked. Native radio buttons underneath, so arrow keys and screen readers work as for any radio group.
function Choice({ legend, name, options, value, onChange }) {
  const picked = options.find((o) => o.key === value);
  return (
    <fieldset className="choice">
      <legend className="choice__legend">{legend}</legend>
      <div className="choice__control">
        <div className="choice__options">
          {options.map((o) => (
            <label key={o.key} className={`choice__card${value === o.key ? " is-selected" : ""}`} title={o.about}>
              <input className="choice__input" type="radio" name={name} value={o.key} checked={value === o.key} onChange={() => onChange(o.key)} />
              <span className="choice__label">{o.label}</span>
            </label>
          ))}
        </div>
        <p className={`choice__about${picked ? "" : " is-empty"}`} aria-live="polite">{picked ? picked.about : "Pick one."}</p>
      </div>
    </fieldset>
  );
}

// chunk size and overlap for the picked chunking strategy; locked until a strategy is picked. "Use defaults" (on
// by default) keeps the strategy's own values; untick it to type or step your own.
function ChunkSettings({ strategy, chunk, problem, onChange, onStep, useDefaults, onUseDefaults }) {
  const id = useId();
  const off = !strategy;
  const locked = off || useDefaults;
  const field = (name, label, value) => (
    <div className="chunkset__field">
      <label className="chunkset__label" htmlFor={`${id}-${name}`}>{label}</label>
      <div className="chunkset__stepper">
        <button type="button" className="chunkset__step" onClick={() => onStep(name, -50)} disabled={locked} aria-label={`Decrease ${label.toLowerCase()} by 50`}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8h8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        </button>
        <input
          id={`${id}-${name}`}
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          value={value}
          disabled={locked}
          aria-invalid={Boolean(problem) || undefined}
          aria-describedby={`${id}-about`}
          onChange={(e) => onChange(name, e.target.value.replace(/[^0-9]/g, ""))}
        />
        <span className="chunkset__unit" aria-hidden="true">chars</span>
        <button type="button" className="chunkset__step" onClick={() => onStep(name, 50)} disabled={locked} aria-label={`Increase ${label.toLowerCase()} by 50`}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8h8M8 4v8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        </button>
      </div>
    </div>
  );
  return (
    <fieldset className="choice chunkset" disabled={off}>
      <legend className="choice__legend">Chunk size</legend>
      <div className="choice__control">
        <div className="chunkset__fields">
          {field("size", strategy?.sizeLabel ?? "Chunk size", chunk.size)}
          {field("overlap", "Overlap", chunk.overlap)}
          <label className="chunkset__defaults">
            <input type="checkbox" checked={useDefaults} disabled={off} onChange={(e) => onUseDefaults(e.target.checked)} />
            <span className="chunkset__tick" aria-hidden="true">
              <svg viewBox="0 0 16 16"><path d="M3.5 8.5 6.5 11.5 12.5 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </span>
            Use defaults
          </label>
        </div>
        <p id={`${id}-about`} className={`choice__about${problem ? " is-error" : off ? " is-empty" : ""}`} aria-live="polite">
          {problem ||
            (off
              ? "Pick a chunking technique first."
              : `${useDefaults ? "Recommended for this technique. " : ""}Each chunk shares ${chunk.overlap} characters with the one before it.`)}
        </p>
      </div>
    </fieldset>
  );
}
