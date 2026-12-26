// RAG Playground: the user's saved pipelines (an uploaded ZIP, the index built from it, the answer model and the
// system prompt), kept in the database by the API (/rag/pipelines, table rag_pipelines).
//
// A pipeline, as the screens use it: { id, name, createdAt, updatedAt, upload: { key, filename, size, fileCount,
// files }, index: (the index's settings and counts), synth: { model, prompt } }. upload.files (what's in the ZIP) isn't
// in the list: pipelineFiles() reads it from the stored ZIP when the steps need it.
//
// Pipelines used to be kept in this browser's localStorage. The first time the list is loaded, any left there are
// moved to the database (POST /rag/pipelines/import) and removed from the browser.

import { authRequest } from "@/lib/auth";

const legacyKey = (userId) => `evalspace.ragPipelines.${userId}`;
const enc = encodeURIComponent;

// the API's pipeline -> the shape the screens use
const fromApi = (p) => ({
  id: p.id,
  name: p.name,
  createdAt: p.created_at,
  updatedAt: p.updated_at,
  upload: { key: p.upload.key, filename: p.upload.filename, size: p.upload.size, fileCount: p.upload.file_count, files: null },
  index: p.index,
  synth: p.synth,
});

// pipelines left in this browser from before they were saved on the server: moved to the database once
async function importLegacy(userId) {
  let list;
  try {
    list = JSON.parse(localStorage.getItem(legacyKey(userId)) || "[]");
  } catch {
    list = [];
  }
  if (!Array.isArray(list) || !list.length) return localStorage.removeItem(legacyKey(userId));
  const pipelines = list
    .filter((p) => p?.index?.id && p.synth?.model && p.synth?.prompt?.trim())
    .map((p) => ({
      name: (p.name || "Untitled").trim().slice(0, 200) || "Untitled",
      index_id: p.index.id,
      answer_model: p.synth.model,
      system_prompt: p.synth.prompt.slice(0, 4000),
      created_at: p.createdAt,
      pages: p.index.pages ?? undefined,
      tables: p.index.tables ?? undefined,
      images: p.index.images ?? undefined,
    }));
  const send = (batch) => authRequest("/rag/pipelines/import", { method: "POST", body: { pipelines: batch } });
  for (let i = 0; i < pipelines.length; i += 200) {
    const batch = pipelines.slice(i, i + 200);
    try {
      await send(batch);
    } catch (err) {
      if (err.status !== 422) throw err; // kept in the browser: tried again next time
      for (const one of batch) await send([one]).catch(() => {}); // one bad entry (e.g. a retired model): the rest still move
    }
  }
  localStorage.removeItem(legacyKey(userId));
}

const imports = new Map(); // userId -> the move in progress or done: once per page load, even when asked twice at once

// most recently changed first
export async function listPipelines(userId) {
  if (userId) {
    if (!imports.has(userId)) imports.set(userId, importLegacy(userId).catch((err) => (imports.delete(userId), Promise.reject(err))));
    try {
      await imports.get(userId);
    } catch (err) {
      if (err.status === 401) throw err; // otherwise the list still loads; the move is tried again next time
    }
  }
  return (await authRequest("/rag/pipelines")).map(fromApi);
}

// what's in a pipeline's ZIP: [{ name, folder, type, size }]
export const pipelineFiles = (id) => authRequest(`/rag/pipelines/${enc(id)}/files`);

// creates it (no id) or saves its name, synthesizer and index; returns what was saved. When an edit moved it to
// another index (e.g. built from a new ZIP), the API deletes the old one if nothing else uses it.
export async function savePipeline(pipeline) {
  const body = { name: pipeline.name, answer_model: pipeline.synth.model, system_prompt: pipeline.synth.prompt, index_id: pipeline.index.id };
  const saved = pipeline.id
    ? await authRequest(`/rag/pipelines/${enc(pipeline.id)}`, { method: "PUT", body })
    : await authRequest("/rag/pipelines", { method: "POST", body });
  return fromApi(saved);
}

// changes the settings of the pipeline's index. The API compares them with the stored ones: nothing changed -> nothing
// done; only the retriever -> updated without re-embedding; anything else -> rebuilt in place. An index shared with
// another pipeline is copied first. -> { change: "none" | "retriever" | "rebuilt", pipeline }
export async function editPipelineIndex(id, settings) {
  const { change, pipeline } = await authRequest(`/rag/pipelines/${enc(id)}/index`, { method: "PUT", body: settings });
  return { change, pipeline: fromApi(pipeline) };
}

// a copy with its own index, named "docs (copy)", "docs (copy 2)", …
export const duplicatePipeline = async (id) => fromApi(await authRequest(`/rag/pipelines/${enc(id)}/duplicate`, { method: "POST" }));

// how many of the user's other pipelines use the same index (pipelines duplicated before duplicates got their own
// index share one)
export const sharingIndex = (pipelines, pipeline) =>
  pipelines.filter((p) => p.id !== pipeline.id && p.index?.id === pipeline.index?.id).length;

// deletes it and its eval runs; its index too when no other pipeline uses it
export async function deletePipeline(id) {
  try {
    await authRequest(`/rag/pipelines/${enc(id)}`, { method: "DELETE" });
  } catch (err) {
    if (err.status !== 404) throw err; // already gone
  }
}

// a name to start from: the ZIP's name without .zip
export const defaultName = (filename) => (filename || "Untitled").replace(/\.zip$/i, "");
