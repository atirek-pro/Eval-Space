"""RAG Playground: embedding models, one class per model the user picks.

- GeminiEmbedder ("gemini-embedding-001"): Google's model, RAG_EMBEDDING_SIZE dimensions (768 by default).
- OpenAIEmbedder ("text-embedding-3-small" 1536 dimensions, "text-embedding-3-large" 3072): OpenAI's models, called
  through OpenRouter (OPENROUTER_API_KEY), which speaks the OpenAI API.

embed(texts, task) returns a float32 numpy array, one row per text, each row scaled to unit length so that a dot
product is the cosine similarity (what the FAISS index uses). task is "document" (chunks being indexed), "query" (a
question) or "similarity" (comparing sentences, for semantic chunking); only Gemini makes use of it.
"""
import numpy as np
from google.genai import types

from config import get_settings
from eval_features.compare_models.llm import get_gemini_client, get_openrouter_client

BATCH = 100  # texts per embedding call
GEMINI_TASKS = {"document": "RETRIEVAL_DOCUMENT", "query": "RETRIEVAL_QUERY", "similarity": "SEMANTIC_SIMILARITY"}


class GeminiEmbedder:
    model = "gemini-embedding-001"

    @property
    def dimensions(self) -> int:
        return get_settings().rag_embedding_size

    async def embed(self, texts: list[str], task: str = "document") -> np.ndarray:
        """Raises LLMNotConfigured, or the Gen AI SDK's errors if a call fails."""
        rows = []
        for start in range(0, len(texts), BATCH):
            response = await get_gemini_client().aio.models.embed_content(
                model=self.model,
                contents=texts[start : start + BATCH],
                config=types.EmbedContentConfig(task_type=GEMINI_TASKS[task], output_dimensionality=self.dimensions),
            )
            rows += [e.values for e in response.embeddings]
        return _unit(rows, self.dimensions)


class OpenAIEmbedder:
    def __init__(self, model: str, dimensions: int):
        self.model = model
        self.dimensions = dimensions

    async def embed(self, texts: list[str], task: str = "document") -> np.ndarray:
        """Raises OpenRouterNotConfigured, or the OpenAI SDK's errors if a call fails."""
        rows = []
        for start in range(0, len(texts), BATCH):
            response = await get_openrouter_client().embeddings.create(
                model=f"openai/{self.model}", input=texts[start : start + BATCH]
            )
            rows += [d.embedding for d in sorted(response.data, key=lambda d: d.index)]
        return _unit(rows, self.dimensions)


EMBEDDERS = {
    "gemini-embedding-001": GeminiEmbedder,
    "text-embedding-3-small": lambda: OpenAIEmbedder("text-embedding-3-small", 1536),
    "text-embedding-3-large": lambda: OpenAIEmbedder("text-embedding-3-large", 3072),
}


def get_embedder(model: str) -> GeminiEmbedder | OpenAIEmbedder:
    return EMBEDDERS[model]()


def _unit(rows: list[list[float]], dimensions: int) -> np.ndarray:
    vectors = np.asarray(rows, dtype="float32").reshape(-1, dimensions)
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    return vectors / np.where(norms == 0, 1, norms)
