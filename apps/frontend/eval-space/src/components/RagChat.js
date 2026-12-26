"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

import { Message } from "@/components/ChatPane";
import { CHUNKING, EMBEDDING_MODELS, RETRIEVERS } from "@/components/CreateIndexDialog";
import { askSession, endSession, startSession } from "@/lib/ragChat";

// RAG Playground, after Play on a saved pipeline: chat with it. The index, the answer model and the system prompt are
// the pipeline's; "Edit pipeline" opens it in the steps to change them, "Your pipelines" goes back to the list.
// Opening the screen starts a chat session on the server (lib/ragChat.js), which loads the index once; every question
// then reuses it. "New chat" ends the session and starts a fresh one; leaving the screen ends it. If the server ended
// the session meanwhile (idle too long, or the index changed), a question starts a new one and is asked again.

const labelOf = (options, key) => options.find((o) => o.key === key)?.label ?? key;
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const MAX_QUESTION = 8000; // as the API allows

const signInAgain = () => window.location.replace("/signin");

export default function RagChat({ name, upload, index, synth, onBack, onEdit, onRunQuestions }) {
  const id = useId();
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const [conn, setConn] = useState({ status: "starting" }); // "starting" | "ready" (with info) | "error" (with message)
  const sessionRef = useRef(null); // promise of the current session's info, or null
  const listRef = useRef(null);
  const inputRef = useRef(null);
  const nextId = useRef(0);
  const files = upload?.files?.length ?? upload?.fileCount ?? 0;

  // starts a session for this pipeline; its state shows once the server answers
  const open = useCallback(() => {
    const started = startSession({ index: { id: index.id }, synth: { model: synth.model, prompt: synth.prompt } });
    sessionRef.current = started;
    started.then(
      (info) => sessionRef.current === started && setConn({ status: "ready", info }),
      (err) => {
        if (err.status === 401) return signInAgain();
        if (sessionRef.current === started) setConn({ status: "error", message: err.message });
      },
    );
    return started;
  }, [index.id, synth.model, synth.prompt]);

  // the session lives as long as the screen: started on arrival, ended on leaving
  useEffect(() => {
    open();
    return () => {
      sessionRef.current?.then((info) => endSession(info.session_id), () => {});
      sessionRef.current = null;
    };
  }, [open]);

  useEffect(() => {
    inputRef.current?.focus(); // ready to type on arrival
  }, []);

  // keep the newest message in view
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [messages]);

  const reconnect = () => {
    setConn({ status: "starting" });
    return open();
  };

  // the current session, or a new one if starting it failed before
  const session = async () => {
    try {
      return await (sessionRef.current ?? reconnect());
    } catch {
      return reconnect();
    }
  };

  // one question -> the reply message's fields
  const reply = async (question) => {
    try {
      let info = await session();
      let answer;
      try {
        answer = await askSession(info.session_id, question);
      } catch (err) {
        if (err.status !== 404) throw err;
        info = await reconnect(); // the session had ended: start a new one and ask again
        answer = await askSession(info.session_id, question);
      }
      return { status: "done", model: answer.model, text: answer.answer, sources: answer.sources, timings: answer.timings };
    } catch (err) {
      if (err.status === 401) signInAgain();
      return { status: "error", text: `Couldn't get an answer: ${err.message}` };
    }
  };

  const send = async (e) => {
    e.preventDefault();
    const query = draft.trim();
    if (!query || busy) return;
    const replyId = ++nextId.current;
    const now = new Date();
    setMessages((list) => [
      ...list,
      { id: ++nextId.current, role: "user", text: query, time: now },
      { id: replyId, role: "ai", model: synth.model, status: "pending", time: now },
    ]);
    setDraft("");
    setBusy(true);
    const result = await reply(query);
    setMessages((list) => list.map((m) => (m.id === replyId ? { ...m, ...result, time: new Date() } : m)));
    setBusy(false);
    inputRef.current?.focus();
  };

  // a fresh conversation: the server forgets this one (its history) and a new session starts
  const newChat = () => {
    sessionRef.current?.then((info) => endSession(info.session_id), () => {});
    setMessages([]);
    reconnect();
    inputRef.current?.focus();
  };

  // Enter sends, Shift+Enter starts a new line
  const onKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.currentTarget.form.requestSubmit();
    }
  };

  return (
    <section className="ragchat" aria-labelledby={`${id}-title`}>
      <header className="ragchat__head">
        <button type="button" className="btn btn--secondary rag__back" onClick={onBack}>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M12.5 8h-9M7 4.5 3.5 8 7 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Your pipelines
        </button>
        <div className="ragchat__title-wrap">
          <h2 className="ragchat__title" id={`${id}-title`}>{name}</h2>
          <p className="ragchat__pipeline">
            <span className="synth__tag ragchat__model" title="Answer model">{synth.model}</span>
            <span className="synth__tag" title="Documents">{upload?.filename} · {files} {files === 1 ? "file" : "files"}</span>
            <span className="synth__tag" title="Index">
              {labelOf(CHUNKING, index.chunking)} · {labelOf(EMBEDDING_MODELS, index.embedding_model)} · {labelOf(RETRIEVERS, index.retriever)}
            </span>
          </p>
        </div>
        <div className="ragchat__tools">
          <button type="button" className="ragchat__tool" aria-expanded={showPrompt} aria-controls={`${id}-prompt`} onClick={() => setShowPrompt((v) => !v)}>
            {showPrompt ? "Hide system prompt" : "System prompt"}
          </button>
          <button type="button" className="ragchat__tool ragchat__newchat" disabled={!messages.length || busy} onClick={newChat}>
            New chat
          </button>
          <button type="button" className="ragchat__tool ragchat__batch" onClick={onRunQuestions} disabled={busy}>
            Run questions
          </button>
          <button type="button" className="ragchat__tool ragchat__edit" onClick={onEdit}>
            Edit pipeline
          </button>
        </div>
      </header>

      {showPrompt && (
        <pre className="ragchat__prompt" id={`${id}-prompt`}>
          {synth.prompt}
        </pre>
      )}

      <div className="chat__log ragchat__log" ref={listRef} role="log" aria-live="polite">
        {messages.length === 0 ? (
          <div className="chat__empty ragchat__empty">
            <p className="ragchat__empty-title">Ask anything about your documents</p>
            <p>
              Questions are answered by <strong>{synth.model}</strong> from the {files} {files === 1 ? "file" : "files"} in{" "}
              <strong>{upload?.filename}</strong>.
            </p>
          </div>
        ) : (
          messages.map((m) => (
            <Message key={m.id} m={m}>
              {m.sources?.length > 0 && <Sources sources={m.sources} timings={m.timings} />}
            </Message>
          ))
        )}
      </div>

      <form className="chat__composer ragchat__composer" onSubmit={send}>
        <label className="sr-only" htmlFor={`${id}-input`}>Ask a question about your documents</label>
        <div className="chat__box">
          <textarea
            ref={inputRef}
            id={`${id}-input`}
            className="chat__input"
            rows={2}
            maxLength={MAX_QUESTION}
            placeholder="Ask a question about your documents…"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <button
            className="chat__send"
            type="submit"
            disabled={!draft.trim() || busy}
            aria-label={busy ? "Waiting for the reply" : "Send"}
            title={busy ? "Waiting for the reply" : "Send"}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M10 15.5v-11M5 9l5-5 5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
        <p className="ragchat__hint">
          <Connection conn={conn} onRetry={reconnect} />
          <span aria-hidden="true"> · </span>
          Enter to send · Shift+Enter for a new line
        </p>
      </form>
    </section>
  );
}

// where the session stands: loading the index, ready, or couldn't start (with Try again)
function Connection({ conn, onRetry }) {
  if (conn.status === "ready") {
    const { chunks, index_cached: cached } = conn.info;
    return (
      <span className="ragchat__conn is-ready" role="status">
        Index ready · {chunks.toLocaleString()} {chunks === 1 ? "chunk" : "chunks"}
        {cached ? " · from memory" : ""}
      </span>
    );
  }
  if (conn.status === "error") {
    return (
      <span className="ragchat__conn is-error" role="alert">
        Couldn&apos;t load the index: {conn.message}{" "}
        <button type="button" className="ragchat__retry" onClick={onRetry}>Try again</button>
      </span>
    );
  }
  return (
    <span className="ragchat__conn is-starting" role="status">
      Loading the index…
    </span>
  );
}

// the passages the answer was given, numbered as it cites them, and how long the answer took
export function Sources({ sources, timings }) {
  return (
    <details className="ragchat__sources">
      <summary>
        {sources.length} {sources.length === 1 ? "source" : "sources"}
        {timings && <span className="ragchat__timing"> · answered in {seconds(timings.total_ms)}</span>}
      </summary>
      <ol className="ragchat__source-list">
        {sources.map((s) => (
          <li key={s.n} className="ragchat__source">
            <p className="ragchat__source-head">
              <span className="ragchat__source-n">[{s.n}]</span> {s.source} · page {s.page}
              {s.kind !== "text" && <span className="ragchat__source-kind"> · {s.kind}</span>}
            </p>
            <p className="ragchat__source-text">{s.text.length > 320 ? `${s.text.slice(0, 320)}…` : s.text}</p>
          </li>
        ))}
      </ol>
    </details>
  );
}
