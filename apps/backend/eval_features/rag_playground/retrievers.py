"""RAG Playground: retrieval methods, one class per method the user picks. Each searches a stored FAISS index
(faiss_index.py), embedding the question with the same model the index was built with.

- VanillaRetriever ("vanilla"): vector search. FAISS finds the chunks whose embeddings are closest to the question's
  (cosine similarity).
- HybridRetriever ("hybrid"): vector search and keyword search (BM25) together, their rankings merged with
  reciprocal rank fusion.
- RerankRetriever ("rerank"): vector search for a wider set of candidates, then Gemini scores how well each one
  answers the question and the best come first.

search(index, query, k) returns the k best chunks, each with a "score".

The BM25 keyword index (word counts per chunk) is built the first time a loaded index is searched and kept on it, so
in a chat session (sessions.py), where the same loaded index answers every question, only the first question pays
for it.
"""
import json
import math
import re
from collections import Counter

from google.genai import types

from config import get_settings
from eval_features.compare_models.llm import get_gemini_client

from .embedders import get_embedder
from .faiss_index import RagIndex

RRF_K = 60  # the usual constant for reciprocal rank fusion
RERANK_CANDIDATES = 20  # chunks the re-ranker looks at


class VanillaRetriever:
    kind = "vanilla"

    async def search(self, index: RagIndex, query: str, k: int = 5) -> list[dict]:
        return [_chunk(index, i, score) for i, score in await vector_search(index, query, k)]


class HybridRetriever(VanillaRetriever):
    kind = "hybrid"

    async def search(self, index: RagIndex, query: str, k: int = 5) -> list[dict]:
        hits = await vector_search(index, query, len(index.chunks))  # every chunk, best first
        by_vector = {i: rank for rank, (i, _) in enumerate(hits, 1)}
        by_keyword = _ranks(keyword_index(index).scores(query))
        fused = [1 / (RRF_K + by_vector[i]) + 1 / (RRF_K + by_keyword[i]) for i in range(len(index.chunks))]
        best = sorted(range(len(fused)), key=lambda i: fused[i], reverse=True)[:k]
        return [_chunk(index, i, fused[i]) for i in best]


class RerankRetriever(VanillaRetriever):
    kind = "rerank"

    async def search(self, index: RagIndex, query: str, k: int = 5) -> list[dict]:
        candidates = [_chunk(index, i, s) for i, s in await vector_search(index, query, RERANK_CANDIDATES)]
        scores = await rerank_scores(query, [c["text"] for c in candidates])
        for chunk, score in zip(candidates, scores):
            chunk["score"] = score
        return sorted(candidates, key=lambda c: c["score"], reverse=True)[:k]


RETRIEVERS = {retriever.kind: retriever for retriever in (VanillaRetriever, HybridRetriever, RerankRetriever)}


def get_retriever(kind: str) -> VanillaRetriever:
    return RETRIEVERS[kind]()


async def vector_search(index: RagIndex, query: str, k: int) -> list[tuple[int, float]]:
    """(row, cosine similarity) of the k chunks closest to the query, best first."""
    q = await get_embedder(index.settings["embedding_model"]).embed([query], "query")
    scores, rows = index.faiss.search(q, min(k, index.faiss.ntotal))
    return [(int(i), float(s)) for i, s in zip(rows[0], scores[0]) if i >= 0]


class Bm25:
    """Okapi BM25 over fixed texts. The word counts are worked out once here; scores() then only looks them up."""

    def __init__(self, texts: list[str], k1: float = 1.5, b: float = 0.75):
        docs = [_words(t) for t in texts]
        self.k1, self.b = k1, b
        self.tf = [Counter(d) for d in docs]
        self.lengths = [len(d) for d in docs]
        self.avg_len = (sum(self.lengths) / len(docs) if docs else 0) or 1.0
        df = Counter(word for d in docs for word in set(d))
        self.idf = {w: math.log(1 + (len(docs) - n + 0.5) / (n + 0.5)) for w, n in df.items()}

    def scores(self, query: str) -> list[float]:
        """How well each text matches the query's words."""
        words = [w for w in set(_words(query)) if w in self.idf]
        out = []
        for tf, length in zip(self.tf, self.lengths):
            score = 0.0
            for word in words:
                if tf[word]:
                    score += self.idf[word] * tf[word] * (self.k1 + 1) / (tf[word] + self.k1 * (1 - self.b + self.b * length / self.avg_len))
            out.append(score)
        return out


def keyword_index(index: RagIndex) -> Bm25:
    """The index's BM25, made on first use and kept on the (cached) loaded index."""
    if index.bm25 is None:
        index.bm25 = Bm25([c["text"] for c in index.chunks])
    return index.bm25


def bm25_scores(query: str, texts: list[str], k1: float = 1.5, b: float = 0.75) -> list[float]:
    """Okapi BM25: how well each text matches the query's words (one-off; keyword_index keeps one for reuse)."""
    return Bm25(texts, k1, b).scores(query)


async def rerank_scores(query: str, texts: list[str]) -> list[float]:
    """Gemini's 0-10 score for how well each passage answers the query, in one call."""
    passages = "\n\n".join(f"[{i}] {t}" for i, t in enumerate(texts))
    prompt = (
        f"Question: {query}\n\nPassages:\n{passages}\n\n"
        f"Score how well each passage answers the question, from 0 (not at all) to 10 (fully). "
        f"Reply with only a JSON list of {len(texts)} numbers, in passage order."
    )
    response = await get_gemini_client().aio.models.generate_content(
        model=get_settings().gemini_model,
        contents=prompt,
        config=types.GenerateContentConfig(response_mime_type="application/json", temperature=0),
    )
    try:
        scores = [float(s) for s in json.loads(response.text)]
    except (TypeError, ValueError):
        scores = []
    return scores if len(scores) == len(texts) else [0.0] * len(texts)  # unusable reply: keep the vector order


def _words(text: str) -> list[str]:
    return re.findall(r"\w+", text.lower())


def _ranks(scores: list[float]) -> list[int]:
    """1-based rank of each score, best first."""
    order = sorted(range(len(scores)), key=lambda i: scores[i], reverse=True)
    ranks = [0] * len(scores)
    for rank, i in enumerate(order, 1):
        ranks[i] = rank
    return ranks


def _chunk(index: RagIndex, i: int, score: float) -> dict:
    return {**index.chunks[i], "score": round(score, 4)}
