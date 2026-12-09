"use client";

import { useEffect, useId, useRef, useState } from "react";

import { CHUNKING, DATA_TYPES, EMBEDDING_MODELS, RETRIEVERS } from "@/components/CreateIndexDialog";
import ModelPicker from "@/components/ModelPicker";
import { authRequest } from "@/lib/auth";

// RAG Playground, step 3: the synthesizer, the last two pieces of the pipeline. The answer model writes the reply from
// the passages the retriever finds; the system prompt tells it how. UI only for now: the choice is kept in the parent
// (so Back and forward keep it) and nothing is sent yet. The models are Gemini's, live from GET /eval/models (the
// same list as Compare Models).
export const MAX_PROMPT = 4000;
export const STARTER_PROMPT = `You are a helpful assistant that answers questions using only the passages provided.
- If the passages don't contain the answer, say that you don't know.
- Keep answers short and clear.
- After each fact, name the file and page it came from.`;

export const synthProblem = ({ model, prompt }) =>
  !model ? "Choose an answer model." : !prompt.trim() ? "Write a system prompt." : "";

const labelOf = (options, key) => options.find((o) => o.key === key)?.label ?? key;

export default function SynthesizerSettings({ index, value, onChange }) {
  const id = useId();
  const [list, setList] = useState({ status: "loading", models: [], error: "" });
  const mounted = useRef(true);

  const load = () =>
    authRequest("/eval/models")
      .then((data) => {
        if (!mounted.current) return;
        const ids = data.models.filter((m) => m.can_query).map((m) => m.id);
        setList({ status: ids.length ? "ready" : "empty", models: ids, error: "" });
      })
      .catch((err) => {
        if (!mounted.current) return;
        if (err.status === 401) {
          window.location.replace("/signin");
          return;
        }
        setList({ status: "error", models: [], error: err.message });
      });

  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, []); // load the list once per visit to this step

  const retry = () => {
    setList({ status: "loading", models: [], error: "" });
    load();
  };

  const set = (field, v) => onChange({ ...value, [field]: v });
  const placeholder = list.status === "loading" ? "Loading models…" : list.status === "ready" ? "Choose a model" : "No models";
  const recap = index && [
    labelOf(DATA_TYPES, index.data_type),
    `${labelOf(CHUNKING, index.chunking)} ${index.chunk_size} / ${index.chunk_overlap}`,
    labelOf(EMBEDDING_MODELS, index.embedding_model),
    labelOf(RETRIEVERS, index.retriever),
  ];

  return (
    <div className="synth">
      {recap && (
        <p className="synth__recap">
          <span className="synth__recap-label">Your index</span>
          {recap.map((r) => (
            <span key={r} className="synth__tag">{r}</span>
          ))}
        </p>
      )}

      <div className="synth__field">
        <div className="synth__head">
          <span className="synth__label" id={`${id}-model`}>Answer model</span>
          <span className="synth__about">Writes the answer from the passages your retriever finds.</span>
        </div>
        <div className="synth__control" role="group" aria-labelledby={`${id}-model`}>
          <ModelPicker label="Answer model" models={list.models} value={value.model || null} onChange={(m) => set("model", m)} placeholder={placeholder} />
          {(list.status === "error" || list.status === "empty") && (
            <p className="synth__alert" role="alert">
              {list.status === "error" ? `Couldn't load the models: ${list.error}` : "No models are available."}
              <button type="button" className="btn btn--secondary btn--sm" onClick={retry}>Try again</button>
            </p>
          )}
        </div>
      </div>

      <div className="synth__field synth__field--grow">
        <div className="synth__head">
          <label className="synth__label" htmlFor={`${id}-prompt`}>System prompt</label>
          <span className="synth__about">How the model should answer. The passages found and the question are added after it.</span>
        </div>
        <div className="synth__control synth__control--grow">
          <textarea
            id={`${id}-prompt`}
            className="synth__prompt"
            value={value.prompt}
            maxLength={MAX_PROMPT}
            placeholder="e.g. Answer only from the passages. If they don't say, reply that you don't know."
            aria-describedby={`${id}-count`}
            onChange={(e) => set("prompt", e.target.value)}
          />
          <div className="synth__prompt-foot">
            <button type="button" className="synth__starter" onClick={() => set("prompt", STARTER_PROMPT)}>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 2.5v11M2.5 8h11" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
              {value.prompt.trim() ? "Replace with starter prompt" : "Use a starter prompt"}
            </button>
            <span className="synth__count" id={`${id}-count`}>
              {value.prompt.length.toLocaleString()} / {MAX_PROMPT.toLocaleString()}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
