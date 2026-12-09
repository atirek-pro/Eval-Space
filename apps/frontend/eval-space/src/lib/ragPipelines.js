// RAG Playground: the user's saved pipelines (an uploaded ZIP, the index built from it, the answer model and the
// system prompt). Frontend only for now: kept in this browser's localStorage, one list per signed-in user. The
// functions are async and shaped like API calls, so moving them to the backend (rag_uploads / rag_indexes plus the
// synthesizer settings) only changes this file.
//
// A pipeline: { id, name, createdAt, updatedAt, upload: { key, filename, size, files }, index: (the /rag/index
// response), synth: { model, prompt } }

import { authRequest } from "@/lib/auth";

const keyFor = (userId) => `evalspace.ragPipelines.${userId}`;

function read(userId) {
  try {
    const list = JSON.parse(localStorage.getItem(keyFor(userId)) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return []; // unreadable: start again rather than break the page
  }
}

function write(userId, list) {
  localStorage.setItem(keyFor(userId), JSON.stringify(list));
}

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

// newest first
export async function listPipelines(userId) {
  return read(userId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// adds it (no id) or replaces the one with its id; returns what was saved. When an edit replaced the pipeline's index
// with another one (e.g. built from a new ZIP), the old index is deleted if nothing else uses it.
export async function savePipeline(userId, pipeline) {
  const list = read(userId);
  const now = new Date().toISOString();
  const saved = pipeline.id
    ? { ...pipeline, updatedAt: now }
    : { ...pipeline, id: newId(), createdAt: now, updatedAt: now };
  const at = list.findIndex((p) => p.id === saved.id);
  const previous = at === -1 ? null : list[at];
  if (at === -1) list.push(saved);
  else list[at] = saved;
  write(userId, list);
  if (previous?.index?.id && previous.index.id !== saved.index?.id && sharingIndex(list, previous) === 0) {
    // best effort: the pipeline is saved either way, and a leftover index only takes space
    await authRequest(`/rag/indexes/${encodeURIComponent(previous.index.id)}`, { method: "DELETE" }).catch(() => {});
  }
  return saved;
}

// changes the settings of the pipeline's index (PUT /rag/indexes/{id}). The backend compares them with the stored
// ones: nothing changed -> nothing done; only the retriever -> updated without re-embedding; anything else -> the
// index is rebuilt in place (same id). An index still shared with another pipeline (duplicated before duplicates got
// their own) is copied first, so the other pipeline keeps the old one. Saves the pipeline with the result and returns
// { change: "none" | "retriever" | "rebuilt", pipeline }.
export async function editPipelineIndex(userId, id, settings) {
  const list = read(userId);
  let pipeline = list.find((p) => p.id === id);
  if (!pipeline) throw new Error("That pipeline no longer exists.");
  if (sharingIndex(list, pipeline) > 0) {
    const copy = await authRequest(`/rag/indexes/${encodeURIComponent(pipeline.index.id)}/duplicate`, { method: "POST" });
    pipeline = await savePipeline(userId, { ...pipeline, index: { ...pipeline.index, ...copy } });
  }
  const { change, index } = await authRequest(`/rag/indexes/${encodeURIComponent(pipeline.index.id)}`, { method: "PUT", body: settings });
  if (change === "none") return { change, pipeline };
  // pages, tables and images are only known right after a build; otherwise keep the ones we have
  const known = Object.fromEntries(Object.entries(index).filter(([, v]) => v !== null));
  return { change, pipeline: await savePipeline(userId, { ...pipeline, index: { ...pipeline.index, ...known } }) };
}

// a copy under a new id and the next free copy name ("docs (copy)", "docs (copy 2)", …), with its own index: the API
// copies the index's files into a new folder and adds a rag_indexes row with a new id (POST /rag/indexes/{id}/
// duplicate). If that fails nothing is saved and the error is passed on.
export async function duplicatePipeline(userId, id) {
  const original = read(userId).find((p) => p.id === id);
  if (!original) throw new Error("That pipeline no longer exists.");
  const copy = await authRequest(`/rag/indexes/${encodeURIComponent(original.index.id)}/duplicate`, { method: "POST" });
  const list = read(userId);
  const base = original.name.replace(/ \(copy(?: \d+)?\)$/, "");
  const taken = new Set(list.map((p) => p.name));
  let name = `${base} (copy)`;
  for (let n = 2; taken.has(name); n++) name = `${base} (copy ${n})`;
  const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = original;
  return savePipeline(userId, { ...rest, name, index: { ...original.index, ...copy } });
}

// how many of the user's other pipelines use the same index (pipelines duplicated before duplicates got their own
// index share one)
export const sharingIndex = (pipelines, pipeline) =>
  pipelines.filter((p) => p.id !== pipeline.id && p.index?.id === pipeline.index?.id).length;

// removes it from the list. When no other pipeline uses its index, the index goes too (DELETE /rag/indexes/{id}:
// its files in storage and its database row, plus the ZIP when nothing else was built from it). If that fails, the
// pipeline stays and the error is passed on, so it can be tried again.
export async function deletePipeline(userId, id) {
  const list = read(userId);
  const pipeline = list.find((p) => p.id === id);
  if (!pipeline) return;
  if (pipeline.index?.id && sharingIndex(list, pipeline) === 0) {
    try {
      await authRequest(`/rag/indexes/${encodeURIComponent(pipeline.index.id)}`, { method: "DELETE" });
    } catch (err) {
      if (err.status !== 404) throw err; // 404: already gone, so just drop it from the list
    }
  }
  write(userId, read(userId).filter((p) => p.id !== id));
}

// a name to start from: the ZIP's name without .zip
export const defaultName = (filename) => (filename || "Untitled").replace(/\.zip$/i, "");
