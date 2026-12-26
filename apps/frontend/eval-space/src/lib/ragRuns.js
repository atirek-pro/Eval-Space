// RAG Playground: the saved runs of a CSV of questions through a pipeline (/rag/runs, table rag_eval_runs), each
// with its answers and, saved by the server when they finish, its retrieval evaluation and LLM judgement. Each run has
// an evals dashboard (GET /rag/runs/{id}/dashboard), built by the backend from what's stored.
import { authRequest } from "@/lib/auth";
import { SOURCES_COLUMN } from "@/lib/ragBatch";

const enc = encodeURIComponent;

export const EVALS_PATH = "/dashboard/rag-playground/evals";
export const dashboardHref = (runId) => `${EVALS_PATH}/run?id=${enc(runId)}`;
export const evalsHref = (pipelineId) => (pipelineId ? `${EVALS_PATH}?pipeline=${enc(pipelineId)}` : EVALS_PATH);

// newest first: headline numbers only. pipelineId: just that pipeline's.
export const listRuns = (pipelineId) => authRequest(pipelineId ? `/rag/runs?pipeline_id=${enc(pipelineId)}` : "/rag/runs");
// everything: the pipeline as it was, the answers and both results
export const getRun = (id) => authRequest(`/rag/runs/${enc(id)}`);
export const runDashboard = (id) => authRequest(`/rag/runs/${enc(id)}/dashboard`);
export const deleteRun = (id) => authRequest(`/rag/runs/${enc(id)}`, { method: "DELETE" });

// a run is still being evaluated while either part is
export const isRunning = (run) => run.retrieval_status === "running" || run.judge_status === "running";

const cell = (value) => {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

// a saved run (GET /rag/runs/{id}) as the results CSV, with the same columns as the Run questions screen's download
export function runCsv(run) {
  const retrieval = run.retrieval;
  const judgement = run.judgement;
  const ks = retrieval?.ks ?? [];
  const metrics = judgement?.metrics ?? [];
  const evaluated = new Map((retrieval?.rows ?? []).map((r) => [r.number, r]));
  const judged = new Map((judgement?.rows ?? []).map((r) => [r.number, r]));
  const hasExpected = run.answers.some((a) => a.expected_answer);
  const columns = [
    "question",
    ...(hasExpected ? ["expected_answer"] : []),
    ...(retrieval ? [SOURCES_COLUMN] : []),
    "answer", "status", "error", "sources", "model", "retrieval_ms", "generation_ms", "total_ms",
    ...ks.flatMap((k) => [`precision@${k}`, `recall@${k}`]),
    ...metrics.flatMap((m) => [`judge_${m}`, `judge_${m}_stdev`]),
  ];
  const lines = run.answers.map((a) => {
    const scores = evaluated.get(a.number)?.scores;
    const judge = judged.get(a.number)?.scores;
    return [
      a.question,
      ...(hasExpected ? [a.expected_answer] : []),
      ...(retrieval ? [a.reference_sources.join("; ")] : []),
      a.answer ?? "",
      a.answer != null ? "answered" : a.error?.startsWith("Not run") ? "not run" : "failed",
      a.answer != null ? "" : a.error,
      a.sources.map((s) => `[${s.n}] ${s.source} p.${s.page}`).join("; "),
      a.model ?? "",
      a.timings?.retrieval_ms ?? "",
      a.timings?.generation_ms ?? "",
      a.timings?.total_ms ?? "",
      ...ks.flatMap((k) => [scores?.[k]?.precision ?? "", scores?.[k]?.recall ?? ""]),
      ...metrics.flatMap((m) => [judge?.[m]?.mean ?? "", judge?.[m]?.stdev ?? ""]),
    ]
      .map(cell)
      .join(",");
  });
  return "\ufeff" + [columns.join(","), ...lines].join("\r\n") + "\r\n"; // BOM: Excel reads it as UTF-8
}
