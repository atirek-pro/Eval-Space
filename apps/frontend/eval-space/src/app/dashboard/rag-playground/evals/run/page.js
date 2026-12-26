import { Suspense } from "react";

import EvalDashboard from "@/components/EvalDashboard";

export const metadata = {
  title: "Eval dashboard · RAG Playground · Eval Space",
};

function Loading() {
  return (
    <p className="rag__loading" role="status">
      <span className="run__spinner" aria-hidden="true"></span>
      Loading the dashboard…
    </p>
  );
}

// RAG Playground: one run's evals dashboard, /dashboard/rag-playground/evals/run?id=<run id>. The run is in the query
// rather than the path: the shared layout reads the path, which a dynamic segment would keep from being prerendered.
// The search params are request data, so they're read inside Suspense.
export default function EvalDashboardPage({ searchParams }) {
  return (
    <div className="app__page">
      <Suspense fallback={<Loading />}>
        {searchParams.then((sp) => <EvalDashboard runId={typeof sp.id === "string" ? sp.id : ""} />)}
      </Suspense>
    </div>
  );
}
