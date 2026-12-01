import BenchmarkBoard from "@/components/BenchmarkBoard";

export const metadata = {
  title: "Benchmarks · Compare Models · Eval Space",
};

// Benchmarks: models ranked by benchmark score per domain, from modelgrep.com (fetched in the browser).
export default function BenchmarksPage() {
  return (
    <div className="app__page benchmarks">
      <BenchmarkBoard />
    </div>
  );
}
