import { Suspense } from "react";

import EvalRuns from "@/components/EvalRuns";

export const metadata = {
  title: "Eval dashboards · RAG Playground · Eval Space",
};

function Loading() {
  return (
    <p className="rag__loading" role="status">
      <span className="run__spinner" aria-hidden="true"></span>
      Loading…
    </p>
  );
}

// RAG Playground, "Eval dashboards": the user's runs of a CSV of questions, each opening its evals dashboard.
// ?pipeline=<id> shows one pipeline's runs. The search params are request data, so they're read inside Suspense.
export default function EvalRunsPage({ searchParams }) {
  return (
    <div className="app__page">
      <Suspense fallback={<Loading />}>
        {searchParams.then((sp) => (
          <EvalRuns pipelineId={typeof sp.pipeline === "string" ? sp.pipeline : ""} />
        ))}
      </Suspense>
    </div>
  );
}
