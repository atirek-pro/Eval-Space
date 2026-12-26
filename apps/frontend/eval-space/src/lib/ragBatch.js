// RAG Playground, "Run questions": a CSV of questions run one by one through a pipeline (its index and synthesizer),
// using the same chat session endpoints as the chat screen (lib/ragChat.js). Each question gets its own short
// session, so earlier answers don't leak into later ones as chat history; after the first question the server has
// the index in memory, so a session costs a few milliseconds.
//
// When the CSV has a reference_sources column (the ground truth: where each answer is in the documents), the run is
// followed by a retrieval evaluation on the backend (/rag/evaluations): RAGAS' precision@K and recall@K of the
// pipeline's retriever against those places. No LLM judges anything.
//
// Then, unless switched off, the answers are judged on the backend (/rag/judgements): DeepEval metrics (relevancy,
// faithfulness, correctness against expected_answer, ...) scored by an LLM judge, each score the mean of several runs.
//
// Each run is saved (/rag/runs: the answers, then both evaluations save their results into it on the server), so its
// evals dashboard can be opened then or later (lib/ragRuns.js).
import { authRequest } from "@/lib/auth";
import { fileProblem, parseCsv, REQUIRED_COLUMN } from "@/lib/csv";
import { askSession, endSession, startSession } from "@/lib/ragChat";

export const MAX_QUESTIONS = 200;
const EXPECTED_COLUMNS = ["expected_answer", "expected", "reference", "answer"]; // the first one found is used
export const SOURCES_COLUMN = "reference_sources";
const SOURCES_COLUMNS = [SOURCES_COLUMN, "relevant_sources", "ground_truth_sources"]; // the first one found is used
const MAX_PLACES = 20; // per question, as the API allows
const RETRIES = 2; // for "busy" (rate limit) replies: wait and try again
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One ground-truth place, checked with the API's rules (evaluation.py parse_place): "folder/file.pdf#3" is page 3 of
// that file, "file.pdf" any page of it. -> the text, trimmed, or { error }
export function checkPlace(text) {
  const place = text.trim();
  const [file, ...rest] = place.split("#");
  if (!file.trim()) return { error: `"${place}" has no file name.` };
  if (!rest.length) return { place };
  const page = rest.join("#").trim();
  if (!page) return { error: `"${place}" has "#" but no page number after it.` };
  if (!/^\d+$/.test(page) || Number(page) < 1) return { error: `"${place}": the page after "#" must be a number from 1.` };
  return { place };
}

// a reference_sources cell -> { places } or { error }: places are separated by ";"
function readPlaces(cell) {
  const places = [];
  for (const part of cell.split(";").filter((p) => p.trim())) {
    const checked = checkPlace(part);
    if (checked.error) return checked;
    places.push(checked.place);
  }
  if (places.length > MAX_PLACES) return { error: `${places.length} sources; at most ${MAX_PLACES} per question.` };
  return { places };
}

// a chosen File -> { rows: [{ number, question, expected, sources }], hasExpected, hasSources } or { error }; number:
// the question's place in the file (1 = the first)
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
  const s = SOURCES_COLUMNS.map((name) => header.indexOf(name)).find((i) => i !== -1 && i !== q && i !== e) ?? -1;
  const found = [];
  for (const [n, r] of rows.slice(1).entries()) {
    const question = (r[q] ?? "").trim();
    if (!question) continue;
    const places = s === -1 ? { places: [] } : readPlaces(r[s] ?? "");
    if (places.error) return { error: `Row ${n + 2}, ${header[s]}: ${places.error}` }; // n + 2: the header is row 1
    found.push({ number: found.length + 1, question, expected: e === -1 ? "" : (r[e] ?? "").trim(), sources: places.places });
  }
  if (!found.length) return { error: `The "${REQUIRED_COLUMN}" column has no questions in it.` };
  if (found.length > MAX_QUESTIONS) return { error: `This file has ${found.length} questions. The limit is ${MAX_QUESTIONS} per run.` };
  const hasSources = found.some((r) => r.sources.length);
  if (s !== -1 && !hasSources) return { error: `The "${header[s]}" column is empty. Fill it in to measure retrieval, or remove it.` };
  return { rows: found, hasExpected: e !== -1, hasSources };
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

// --- the retrieval evaluation (/rag/evaluations) ---

// The cut-offs: 1, 3 and K, K being how many passages the pipeline gives its answer model (its sources per answer).
export const cutoffs = (k) => [...new Set([1, 3, k].filter((n) => n >= 1 && n <= Math.max(k, 1)))].sort((a, b) => a - b);

// Starts the evaluation of the rows that have ground truth and polls it until it ends. onProgress({ done, total });
// runId: the saved run, which gets the result when it ends.
// -> the finished evaluation { status, summary: { at_k: { "5": { precision, recall } }, ... }, rows: [...] } (rows in
// the order sent). Throws the API's errors (e.g. 422: a ground-truth file that isn't in the documents).
export async function evaluateRetrieval(index, rows, ks, { runId, onProgress, stopped } = {}) {
  let ev = await authRequest("/rag/evaluations", {
    method: "POST",
    body: { index_id: index.id, ks, run_id: runId ?? undefined, rows: rows.map((r) => ({ question: r.question, references: r.sources, number: r.number })) },
  });
  while (ev.status === "running") {
    if (stopped?.()) {
      authRequest(`/rag/evaluations/${ev.id}`, { method: "DELETE" }).catch(() => {}); // left the screen: stop it
      return null;
    }
    onProgress?.(ev.progress);
    await wait(800);
    ev = await authRequest(`/rag/evaluations/${ev.id}`);
  }
  onProgress?.(ev.progress);
  return ev;
}

// --- LLM as a judge (/rag/judgements) ---

let optionsRequest = null;
// the judge's metrics, limits and defaults (asked once)
export function judgingOptions() {
  optionsRequest ??= authRequest("/rag/judgements/metrics").catch((err) => {
    optionsRequest = null; // ask again next time
    throw err;
  });
  return optionsRequest;
}

// how many answers one judgement can take at `runs` runs per score (the API caps questions and runs in all)
export const judgeLimit = (options, runs) =>
  Math.max(1, Math.min(options.max_questions, Math.floor(options.max_total_runs / (options.metrics.length * runs))));

const clip = (text) => text.trim().slice(0, 20000); // the API's longest text

// Starts judging rows [{ number, question, answer, contexts: [passage text], expected }] and polls until it ends.
// runId: the saved run, which gets the result when it ends.
// onProgress({ total_runs, done_runs }); stopped(): Stop was pressed, so it's stopped and what's done is kept;
// gone(): the screen was left, so it's deleted and null returned. -> the judgement { status, summary, rows, ... }
export async function judgeAnswers(rows, { runs, label, runId, onProgress, stopped, gone } = {}) {
  const start = () => authRequest("/rag/judgements", {
    method: "POST",
    body: {
      runs,
      label: label?.slice(0, 200) || undefined,
      run_id: runId ?? undefined,
      rows: rows.map((r) => ({
        number: r.number,
        question: r.question,
        answer: clip(r.answer),
        contexts: r.contexts.map(clip).filter(Boolean).slice(0, 20),
        ...(r.expected?.trim() ? { expected_answer: clip(r.expected) } : {}),
      })),
    },
  });
  let j;
  try {
    j = await start();
  } catch (err) {
    if (err.status !== 409) throw err;
    // one judgement at a time per user: one is still running from a page that was reloaded or closed (it couldn't
    // say so). It's replaced by this one.
    const old = (await authRequest("/rag/judgements")).filter((x) => x.status === "running");
    await Promise.all(old.map((x) => authRequest(`/rag/judgements/${x.id}`, { method: "DELETE" }).catch(() => {})));
    j = await start();
  }
  let stopSent = false;
  while (j.status === "running") {
    if (gone?.()) {
      authRequest(`/rag/judgements/${j.id}`, { method: "DELETE" }).catch(() => {});
      return null;
    }
    if (stopped?.() && !stopSent) {
      stopSent = true;
      j = await authRequest(`/rag/judgements/${j.id}/stop`, { method: "POST" });
      continue;
    }
    onProgress?.(j.progress);
    await wait(1500);
    j = await authRequest(`/rag/judgements/${j.id}`);
  }
  onProgress?.(j.progress);
  return j;
}

// --- the saved run (/rag/runs) ---

// Saves the run's answers (POST /rag/runs) -> its id. rows: the file's rows; results: what each got, by row. Passage
// texts aren't sent: the dashboard shows where each came from, and the judge gets them directly.
export async function saveRun(pipeline, csvFilename, rows, results) {
  const { id } = await authRequest("/rag/runs", {
    method: "POST",
    body: {
      pipeline_id: pipeline.id,
      csv_filename: csvFilename.slice(0, 300),
      rows: rows.map((row, i) => {
        const r = results[i] ?? {};
        const answered = r.status === "done";
        return {
          number: row.number,
          question: row.question,
          expected_answer: row.expected ? row.expected.slice(0, 20000) : null,
          reference_sources: row.sources,
          answer: answered ? (r.answer ?? "").slice(0, 50000) : null,
          sources: answered ? (r.sources ?? []).map(({ n, source, page, kind, score }) => ({ n, source, page, kind, score })) : [],
          model: answered ? r.model : null,
          timings: answered ? r.timings : null,
          error: answered ? null : (r.error ?? "Not run: the run was stopped first.").slice(0, 2000),
        };
      }),
    },
  });
  return id;
}

const cell = (value) => {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

// the run's results as CSV text, one row per question in the file's order; with an evaluation, each question's
// ground truth and its precision@K and recall@K at every K; with a judgement, each metric's judge score (the mean of
// its runs) and how much the runs disagreed
export function resultsCsv(rows, results, hasExpected, evaluation = null, judgement = null) {
  const ks = evaluation?.ks ?? [];
  const evaluated = evaluation ? rows.map((row) => evaluation.byRow.get(row)) : [];
  const metrics = judgement?.metrics ?? [];
  const columns = [
    "question",
    ...(hasExpected ? ["expected_answer"] : []),
    ...(evaluation ? [SOURCES_COLUMN] : []),
    "answer", "status", "error", "sources", "model", "retrieval_ms", "generation_ms", "total_ms",
    ...ks.flatMap((k) => [`precision@${k}`, `recall@${k}`]),
    ...metrics.flatMap((m) => [`judge_${m}`, `judge_${m}_stdev`]),
  ];
  const lines = rows.map((row, i) => {
    const r = results[i] ?? {};
    const sources = (r.sources ?? []).map((s) => `[${s.n}] ${s.source} p.${s.page}`).join("; ");
    const status = r.status === "done" ? "answered" : r.status === "error" ? "failed" : "not run";
    return [
      row.question,
      ...(hasExpected ? [row.expected] : []),
      ...(evaluation ? [row.sources.join("; ")] : []),
      r.answer ?? "",
      status,
      r.error ?? "",
      sources,
      r.model ?? "",
      r.timings?.retrieval_ms ?? "",
      r.timings?.generation_ms ?? "",
      r.timings?.total_ms ?? "",
      ...ks.flatMap((k) => {
        const score = evaluated[i]?.scores?.[k];
        return [score?.precision ?? "", score?.recall ?? ""];
      }),
      ...metrics.flatMap((m) => {
        const judged = judgement.byRow.get(row)?.scores?.[m];
        return [judged?.mean ?? "", judged?.stdev ?? ""];
      }),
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
