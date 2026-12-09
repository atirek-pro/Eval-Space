// RAG Playground chat: talks to the backend's chat sessions (/rag/sessions). Starting a session loads the pipeline's
// FAISS index on the server once; each question then reuses it. A session ends after a while without questions (or
// when its index changes); asking in an ended session answers 404, and the caller starts a new one.
import { authRequest } from "@/lib/auth";

// -> { session_id, retriever, chunks, idle_minutes, index_cached, load_ms }
export const startSession = ({ index, synth }) =>
  authRequest("/rag/sessions", {
    method: "POST",
    body: { index_id: index.id, answer_model: synth.model, system_prompt: synth.prompt },
  });

// -> { answer, model, sources: [{ n, source, page, kind, text, score }], timings: { retrieval_ms, generation_ms, total_ms } }
export const askSession = (sessionId, question) =>
  authRequest(`/rag/sessions/${encodeURIComponent(sessionId)}/messages`, { method: "POST", body: { question } });

// best effort: an ended or unknown session is already gone, and idle sessions end on their own anyway
export const endSession = (sessionId) =>
  authRequest(`/rag/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
