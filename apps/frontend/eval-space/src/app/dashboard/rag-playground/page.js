import RagPlayground from "@/components/RagPlayground";

export const metadata = {
  title: "RAG Playground · Eval Space",
};

// RAG Playground: a major section of its own (no sub-sections). The title and "Connect Data Source" for now.
export default function RagPlaygroundPage() {
  return (
    <div className="app__page">
      <RagPlayground />
    </div>
  );
}
