// RAG Playground, "Run questions": a CSV of questions run one by one through a pipeline (its index and synthesizer),
// using the same chat session endpoints as the chat screen (lib/ragChat.js). Each question gets its own short
// session, so earlier answers don't leak into later ones as chat history; after the first question the server has
// the index in memory, so a session costs a few milliseconds.
import { fileProblem, parseCsv, REQUIRED_COLUMN } from "@/lib/csv";
import { askSession, endSession, startSession } from "@/lib/ragChat";

export const MAX_QUESTIONS = 200;
const EXPECTED_COLUMNS = ["expected_answer", "expected", "reference", "answer"]; // the first one found is used
const RETRIES = 2; // for "busy" (rate limit) replies: wait and try again
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// a chosen File -> { rows: [{ question, expected }], hasExpected } or { error }
export async function readQuestions(file) {
  const problem = fileProblem(file.name, file.size);
  if (problem) return { error: problem };
  let text;
  try {
    text = await file.text();
  } catch {
    return { error: "Couldn't read this file. Check it's a plain-text CSV and try again." };
  }
  const rows = parseCsv(text);
  const header = (rows[0] ?? []).map((h) => h.trim().toLowerCase());
  const q = header.indexOf(REQUIRED_COLUMN);
  if (q === -1) return { error: `No "${REQUIRED_COLUMN}" column found. The first row must name the columns, including "${REQUIRED_COLUMN}".` };
  const e = EXPECTED_COLUMNS.map((name) => header.indexOf(name)).find((i) => i !== -1 && i !== q) ?? -1;
  const found = rows
    .slice(1)
    .map((r) => ({ question: (r[q] ?? "").trim(), expected: e === -1 ? "" : (r[e] ?? "").trim() }))
    .filter((r) => r.question);
  if (!found.length) return { error: `The "${REQUIRED_COLUMN}" column has no questions in it.` };
  if (found.length > MAX_QUESTIONS) return { error: `This file has ${found.length} questions. The limit is ${MAX_QUESTIONS} per run.` };
  return { rows: found, hasExpected: e !== -1 };
}

// one question through the pipeline, in a session of its own -> the API's reply
export async function runQuestion(pipeline, question) {
  const session = await startSession(pipeline);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        return await askSession(session.session_id, question);
      } catch (err) {
        if (err.status !== 429 || attempt >= RETRIES) throw err;
        await wait(2000 * (attempt + 1)); // the model is rate limited: back off, then try again
      }
    }
  } finally {
    endSession(session.session_id); // best effort, not awaited
  }
}

const cell = (value) => {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

// the run's results as CSV text, one row per question in the file's order
export function resultsCsv(rows, results, hasExpected) {
  const columns = ["question", ...(hasExpected ? ["expected_answer"] : []), "answer", "status", "error", "sources", "model", "retrieval_ms", "generation_ms", "total_ms"];
  const lines = rows.map((row, i) => {
    const r = results[i] ?? {};
    const sources = (r.sources ?? []).map((s) => `[${s.n}] ${s.source} p.${s.page}`).join("; ");
    const status = r.status === "done" ? "answered" : r.status === "error" ? "failed" : "not run";
    return [
      row.question,
      ...(hasExpected ? [row.expected] : []),
      r.answer ?? "",
      status,
      r.error ?? "",
      sources,
      r.model ?? "",
      r.timings?.retrieval_ms ?? "",
      r.timings?.generation_ms ?? "",
      r.timings?.total_ms ?? "",
    ]
      .map(cell)
      .join(",");
  });
  return "﻿" + [columns.join(","), ...lines].join("\r\n") + "\r\n"; // BOM: Excel reads it as UTF-8
}

// saves text as a file in the browser's downloads
export function download(filename, text, type = "text/csv;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
