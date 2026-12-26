"use client";

import { useEffect, useState } from "react";

import { authRequest, getMe } from "@/lib/auth";
import { defaultName, deletePipeline, duplicatePipeline, editPipelineIndex, listPipelines, pipelineFiles, savePipeline } from "@/lib/ragPipelines";

import CreateIndexDialog, { CHUNKING, DATA_TYPES, EMBEDDING_MODELS, RETRIEVERS } from "@/components/CreateIndexDialog";
import DataSourcePicker from "@/components/DataSourcePicker";
import DocumentList from "@/components/DocumentList";
import PipelineList from "@/components/PipelineList";
import RagBatch from "@/components/RagBatch";
import RagChat from "@/components/RagChat";
import SynthesizerSettings, { synthProblem } from "@/components/SynthesizerSettings";

// RAG Playground's main screen. On arrival it loads the user's saved pipelines from the API (lib/ragPipelines.js): if
// there are any it shows them (PipelineList: Edit, Duplicate, Play, Run questions, Eval dashboard), otherwise it goes
// straight to building one.
// Building is a guided flow: a step tracker, then the current step's panel.
// Step 1 uploads the picked ZIP to the API (POST /rag/upload, stored in Neon Object Storage) before moving on.
// Step 2 lists the files the API found inside the ZIP; Create index builds a FAISS index from them (POST /rag/index)
// and shows what went into it. Step 3 picks the synthesizer: the model that answers and its system prompt. "Save
// pipeline" stores it and lands on the list; Play there opens the chat (RagChat).
const STEPS = [
  { key: "connect", title: "Connect data source", about: "Upload a ZIP or connect a store" },
  { key: "index", title: "Create index", about: "Review files, build the index" },
  { key: "synthesizer", title: "Configure synthesizer", about: "Answer model and prompt" },
];

export default function RagPlayground() {
  const [current, setCurrent] = useState(0);
  const [zip, setZip] = useState(null);
  const [notice, setNotice] = useState("");
  const [indexing, setIndexing] = useState(false); // the Create index dialog is open
  const [uploading, setUploading] = useState(false);
  const [uploaded, setUploaded] = useState(null); // { file, key, filename, size, files }: the ZIP that's in storage
  const [index, setIndex] = useState(null); // the last index built from that ZIP (the /rag/index response)
  const [synth, setSynth] = useState({ model: "", prompt: "" }); // step 3: the answer model and its system prompt
  const synthIssue = synthProblem(synth);
  const [view, setView] = useState("loading"); // "loading" | "list" | "build" | "chat" | "batch"
  const [pipelines, setPipelines] = useState([]); // the user's saved pipelines, newest first
  const [editing, setEditing] = useState(null); // the saved pipeline being edited in the steps, or null for a new one
  const [active, setActive] = useState(null); // the pipeline being played in the chat
  const [highlight, setHighlight] = useState(null); // id of the pipeline just saved or duplicated
  const [saving, setSaving] = useState(false);
  const [indexChange, setIndexChange] = useState(null); // what the last "Edit index" did: "none" | "retriever" | "rebuilt"
  // editing a saved pipeline and still on its index (not one from a newly uploaded ZIP): step 2 edits that index
  const editingIndex = Boolean(editing && index && index.id === editing.index.id);

  const signInAgain = () => window.location.replace("/signin");
  const showList = () => {
    setNotice("");
    setView("list");
  };

  // on arrival: whose pipelines, and are there any? Yes: the list. No: build the first one.
  useEffect(() => {
    let live = true;
    getMe()
      .then(async (me) => {
        const list = await listPipelines(me.id);
        if (!live) return;
        setPipelines(list);
        setView(list.length ? "list" : "build");
      })
      .catch((err) => {
        if (!live) return;
        if (err.status === 401) return signInAgain();
        setNotice(`Couldn't load your pipelines: ${err.message}`);
        setView("build");
      });
    return () => {
      live = false;
    };
  }, []);

  const refresh = async (newId) => {
    setPipelines(await listPipelines());
    setHighlight(newId ?? null);
  };

  // the steps, empty (a new pipeline) or filled from a saved one, which then opens at step 3
  const openBuilder = (pipeline = null) => {
    setEditing(pipeline);
    setZip(null);
    setUploaded(pipeline ? { file: null, ...pipeline.upload } : null);
    setIndex(pipeline?.index ?? null);
    setSynth(pipeline?.synth ?? { model: "", prompt: "" });
    setCurrent(pipeline ? 2 : 0);
    setNotice("");
    setIndexChange(null);
    setView("build");
    if (pipeline) {
      // what's in its ZIP (step 2 lists it): read from the stored ZIP, as the list doesn't carry it
      pipelineFiles(pipeline.id)
        .then((files) => setUploaded((u) => (u && u.key === pipeline.upload.key && !u.file ? { ...u, files } : u)))
        .catch((err) => {
          if (err.status === 401) return signInAgain();
          setNotice(`Couldn't list the files in ${pipeline.upload.filename}: ${err.message}`);
        });
    }
  };

  const save = async () => {
    if (synthIssue || !index || saving) return;
    setSaving(true);
    try {
      const saved = await savePipeline({ ...(editing ?? { name: defaultName(uploaded.filename) }), index, synth });
      await refresh(saved.id);
      setEditing(null);
      showList();
    } catch (err) {
      if (err.status === 401) return signInAgain();
      setNotice(`Couldn't save the pipeline: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  // the list after a delete; with none left, building the first one again, as for a new user
  const remove = async (pipeline) => {
    setNotice("");
    try {
      await deletePipeline(pipeline.id);
    } catch (err) {
      if (err.status === 401) return signInAgain();
      setNotice(`Couldn't delete "${pipeline.name}": ${err.message}`);
      return;
    }
    const list = await listPipelines();
    setPipelines(list);
    setHighlight(null);
    if (!list.length) openBuilder();
  };

  const duplicate = async (pipeline) => {
    setNotice("");
    try {
      const copy = await duplicatePipeline(pipeline.id);
      await refresh(copy.id);
    } catch (err) {
      if (err.status === 401) return signInAgain();
      setNotice(`Couldn't duplicate "${pipeline.name}": ${err.message}`);
    }
  };

  // "Edit index" in step 2: the backend rebuilds it only if needed; the saved pipeline is updated right away (its index
  // has changed whether or not "Save changes" is pressed later)
  const editIndex = async (settings) => {
    const { change, pipeline } = await editPipelineIndex(editing.id, settings);
    setEditing(pipeline);
    setIndex(pipeline.index);
    setIndexChange(change);
    setPipelines(await listPipelines());
    return pipeline.index;
  };

  const play = (pipeline) => {
    setActive(pipeline);
    setView("chat");
  };

  // "Run questions": a CSV of questions through the pipeline, one by one
  const runQuestions = (pipeline) => {
    setActive(pipeline);
    setView("batch");
  };

  const goTo = (step) => {
    setNotice("");
    setCurrent(step);
  };

  // Continue: upload the ZIP (once: coming back from step 2 with the same file doesn't upload it again), then step 2
  const continueToIndex = async () => {
    if (uploading) return;
    if (!zip) return uploaded ? goTo(1) : undefined; // editing a saved pipeline: keep its ZIP
    if (uploaded?.file === zip) return goTo(1);
    setUploading(true);
    setNotice("");
    try {
      const res = await authRequest(`/rag/upload?filename=${encodeURIComponent(zip.name)}`, { method: "POST", form: zip });
      setUploaded({ file: zip, ...res });
      setIndex(null); // a new ZIP: the old index doesn't match it
      setIndexChange(null);
      goTo(1);
    } catch (err) {
      if (err.status === 401) return signInAgain();
      setNotice(`Upload failed: ${err.message}`);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="rag">
      <header className="rag__head">
        <h1 className="rag__title">RAG PLAYGROUND</h1>
        {view === "build" && pipelines.length > 0 && (
          <button type="button" className="ragchat__tool rag__to-list" onClick={showList}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M12.5 8h-9M7 4.5 3.5 8 7 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Your pipelines
          </button>
        )}
      </header>

      {view === "loading" ? (
        <p className="rag__loading" role="status">
          <span className="run__spinner" aria-hidden="true"></span>
          Loading your pipelines…
        </p>
      ) : view === "list" ? (
        <PipelineList
          pipelines={pipelines}
          highlight={highlight}
          notice={notice}
          onNew={() => openBuilder()}
          onEdit={openBuilder}
          onDuplicate={duplicate}
          onPlay={play}
          onRun={runQuestions}
          onDelete={remove}
        />
      ) : view === "chat" ? (
        <RagChat
          name={active.name}
          upload={active.upload}
          index={active.index}
          synth={active.synth}
          onBack={showList}
          onEdit={() => openBuilder(active)}
          onRunQuestions={() => setView("batch")}
        />
      ) : view === "batch" ? (
        <RagBatch pipeline={active} onBack={showList} onChat={() => setView("chat")} />
      ) : (
        <>
          <ol className="steps" aria-label="RAG Playground steps">
            {STEPS.map((s, i) => {
              const state = i < current ? "done" : i === current ? "current" : "upcoming";
              return (
                <li key={s.key} className={`steps__item is-${state}`} aria-current={i === current ? "step" : undefined}>
                  <span className="steps__num" aria-hidden="true">
                    {state === "done" ? (
                      <svg viewBox="0 0 16 16"><path d="M3.5 8.5 6.5 11.5 12.5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    ) : (
                      i + 1
                    )}
                  </span>
                  <span className="steps__text">
                    <span className="steps__title">
                      <span className="sr-only">Step {i + 1}: </span>
                      {s.title}
                      {state === "done" && <span className="sr-only"> (done)</span>}
                      {state === "upcoming" && <span className="sr-only"> (locked)</span>}
                    </span>
                    <span className="steps__about">{s.about}</span>
                  </span>
                </li>
              );
            })}
          </ol>

          {current === 0 ? (
            <section key="connect" className="rag__panel" aria-labelledby="rag-step-title">
              <header className="rag__panel-head">
                <p className="rag__eyebrow">Step 1 of {STEPS.length}</p>
                <h2 className="rag__panel-title" id="rag-step-title">Connect a data source</h2>
                <p className="rag__panel-lead">Bring the documents your RAG pipeline will search: upload a ZIP, or connect where they live.</p>
              </header>

              <fieldset className="rag__source-picker" disabled={uploading}>
                <DataSourcePicker initialZip={zip} onChange={setZip} onNotice={setNotice} />
              </fieldset>

              <footer className="rag__panel-foot">
                <Notice
                  text={notice}
                  hint={
                    uploading
                      ? `Uploading ${zip.name}…`
                      : zip
                        ? "Ready for step 2."
                        : uploaded
                          ? `Using ${uploaded.filename}. Choose another file to replace it.`
                          : "Choose a data source to continue."
                  }
                />
                <button
                  type="button"
                  className={`btn btn--primary rag__continue${uploading ? " is-uploading" : ""}`}
                  disabled={(!zip && !uploaded) || uploading}
                  aria-busy={uploading}
                  onClick={continueToIndex}
                >
                  {uploading ? (
                    <>
                      <span className="run__spinner" aria-hidden="true"></span>
                      Uploading…
                    </>
                  ) : (
                    <>
                      Continue to step 2
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </>
                  )}
                </button>
              </footer>
            </section>
          ) : current === 1 ? (
            <section key="index" className="rag__panel" aria-labelledby="rag-step-title">
              <header className="rag__panel-head">
                <p className="rag__eyebrow">Step 2 of {STEPS.length}</p>
                <h2 className="rag__panel-title" id="rag-step-title">Review your documents</h2>
                <p className="rag__panel-lead">
                  These files were found in <strong className="rag__source">{uploaded?.filename ?? "your data source"}</strong>. Check them, then create the index.
                </p>
              </header>

              <DocumentList documents={uploaded?.files ?? []} />

              {index && <IndexSummary index={index} change={indexChange} />}

              <footer className="rag__panel-foot">
                <button type="button" className="btn btn--secondary rag__back" onClick={() => goTo(0)}>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M12.5 8h-9M7 4.5 3.5 8 7 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  Back
                </button>
                <div className="rag__actions">
                  <button
                    type="button"
                    className={`btn ${index ? `btn--secondary rag__reindex${editingIndex ? " rag__editindex" : ""}` : "btn--primary rag__continue"}`}
                    onClick={() => setIndexing(true)}
                  >
                    {editingIndex ? "Edit index" : index ? "Create another index" : "Create index"}
                  </button>
                  {index && (
                    <button type="button" className="btn btn--primary rag__continue rag__next" onClick={() => goTo(2)}>
                      Continue to step 3
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                  )}
                </div>
              </footer>
            </section>
          ) : (
            <section key="synthesizer" className="rag__panel" aria-labelledby="rag-step-title">
              <header className="rag__panel-head">
                <p className="rag__eyebrow">Step 3 of {STEPS.length}</p>
                <h2 className="rag__panel-title" id="rag-step-title">Configure the synthesizer</h2>
                <p className="rag__panel-lead">Choose the model that answers questions from your index, and tell it how to answer.</p>
              </header>

              <SynthesizerSettings
                index={index}
                value={synth}
                onChange={(v) => {
                  setSynth(v);
                  setNotice("");
                }}
              />

              <footer className="rag__panel-foot">
                <button type="button" className="btn btn--secondary rag__back" onClick={() => goTo(1)}>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M12.5 8h-9M7 4.5 3.5 8 7 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  Back
                </button>
                <Notice text={notice} hint={synthIssue || "Your RAG pipeline is complete."} />
                <button
                  type="button"
                  className="btn btn--primary rag__continue rag__save"
                  disabled={Boolean(synthIssue) || saving}
                  onClick={save}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M3.5 8.5 6.5 11.5 12.5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  {editing ? "Save changes" : "Save pipeline"}
                </button>
              </footer>
            </section>
          )}
        </>
      )}

      {indexing && (
        <CreateIndexDialog
          uploadKey={uploaded?.key}
          fileCount={uploaded?.files?.length ?? uploaded?.fileCount ?? 0}
          current={editingIndex ? index : undefined}
          submit={editingIndex ? editIndex : undefined}
          onBuilt={(result) => {
            if (!editingIndex) {
              setIndex(result);
              setIndexChange(null);
            }
            setIndexing(false);
          }}
          onClose={() => setIndexing(false)}
        />
      )}
    </div>
  );
}

function Notice({ text, hint }) {
  if (!text) return <span className="rag__hint">{hint}</span>;
  return (
    <p className="domainrun__notice" role="status">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 1.75 15 14H1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M8 6.5v3.25M8 11.75v.25" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      {text}
    </p>
  );
}

const labelOf = (options, key) => options.find((o) => o.key === key)?.label ?? key;
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

// what the index was built from and with, once /rag/index has answered
const CHANGE_TITLES = {
  none: "No changes: index kept as it was",
  retriever: "Retriever updated: no rebuild needed",
  rebuilt: "Index rebuilt with your new settings",
};

function IndexSummary({ index, change }) {
  const found = [plural(index.documents, "PDF")];
  if (index.pages != null) found.push(plural(index.pages, "page"));
  found.push(plural(index.chunks, "chunk"));
  if (index.data_type === "multimodal" && index.tables != null) found.push(plural(index.tables, "table"), plural(index.images, "image"));
  const settings = [
    ["Type of data", labelOf(DATA_TYPES, index.data_type)],
    ["Chunking", `${labelOf(CHUNKING, index.chunking)} · ${index.chunk_size.toLocaleString()} / ${index.chunk_overlap.toLocaleString()} chars`],
    ["Embedding model", `${labelOf(EMBEDDING_MODELS, index.embedding_model)} · ${index.dimensions.toLocaleString()} dims`],
    ["Retriever", labelOf(RETRIEVERS, index.retriever)],
  ];
  return (
    <section className="indexdone" aria-labelledby="indexdone-title" role="status">
      <header className="indexdone__head">
        <span className="indexdone__icon" aria-hidden="true">
          <svg viewBox="0 0 16 16"><path d="M3.5 8.5 6.5 11.5 12.5 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </span>
        <div>
          <h3 className="indexdone__title" id="indexdone-title">{CHANGE_TITLES[change] ?? "Index ready"}</h3>
          <p className="indexdone__found">{found.join(" · ")}</p>
        </div>
      </header>
      <dl className="indexdone__settings">
        {settings.map(([term, value]) => (
          <div key={term}>
            <dt>{term}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
