"""RAG Playground: chunking techniques, one class per technique the user picks. Sizes are in characters.

- FixedChunker ("fixed"): pieces of exactly `size` characters, each starting `overlap` characters before the last
  one ended.
- RecursiveChunker ("recursive"): splits at paragraph breaks first, then line breaks, then sentences, then words,
  only going finer where a piece is still too big; then packs neighbouring pieces back together up to `size`, the
  next chunk repeating up to `overlap` characters of whole pieces from the end of the one before.
- SemanticChunker ("semantic"): embeds each sentence and starts a new chunk where the meaning jumps (neighbouring
  sentences much less alike than usual in these documents). A group longer than `size` is cut like Recursive, so
  `size` is the most a chunk can hold and `overlap` applies inside such a cut. Tables and picture descriptions are
  cut like Recursive: they're one thing each, not a run of sentences.

chunk(sections, embedder) takes the sections pdf_readers.py made and returns chunks: the same {"source", "page",
"kind", "text"}, with the text cut. Every chunk stays inside one section (one page of one PDF).
"""
import re

import numpy as np

SEPARATORS = ["\n\n", "\n", ". ", " "]  # coarsest first
SEMANTIC_BREAK_PERCENTILE = 90  # a gap between sentences bigger than 90% of the gaps in the documents starts a chunk


class FixedChunker:
    kind = "fixed"

    def __init__(self, size: int, overlap: int):
        self.size = size
        self.overlap = overlap

    async def chunk(self, sections: list[dict], embedder=None) -> list[dict]:
        return [{**section, "text": piece} for section in sections for piece in self.split(section["text"])]

    def split(self, text: str) -> list[str]:
        starts = range(0, max(len(text) - self.overlap, 1), self.size - self.overlap)
        return [piece for start in starts if (piece := text[start : start + self.size].strip())]


class RecursiveChunker(FixedChunker):
    kind = "recursive"

    def split(self, text: str) -> list[str]:
        merged = _merge(_pieces(text, self.size, SEPARATORS), self.size, self.overlap)
        return [chunk for c in merged if (chunk := c.strip())]


class SemanticChunker(RecursiveChunker):
    kind = "semantic"

    async def chunk(self, sections: list[dict], embedder=None) -> list[dict]:
        sentences = [_sentences(s["text"]) if s["kind"] == "text" else [] for s in sections]
        flat = [sentence for group in sentences for sentence in group]
        vectors = await embedder.embed(flat, "similarity") if len(flat) > 1 else np.zeros((len(flat), 1))

        # how far apart each sentence is from the next one in the same section (1 - cosine similarity)
        gaps, start = [], 0
        for group in sentences:
            v = vectors[start : start + len(group)]
            gaps.append(list(1 - np.sum(v[:-1] * v[1:], axis=1)) if len(group) > 1 else [])
            start += len(group)
        every_gap = [g for section_gaps in gaps for g in section_gaps]
        threshold = np.percentile(every_gap, SEMANTIC_BREAK_PERCENTILE) if every_gap else 1.0

        chunks = []
        for section, group, section_gaps in zip(sections, sentences, gaps):
            if not group:  # a table or a picture: cut by size only
                chunks += [{**section, "text": piece} for piece in self.split(section["text"])]
                continue
            topics, current = [], [group[0]]
            for sentence, gap in zip(group[1:], section_gaps):
                if gap > threshold:
                    topics.append(current)
                    current = []
                current.append(sentence)
            topics.append(current)
            chunks += [{**section, "text": piece} for topic in topics for piece in self.split(" ".join(topic))]
        return chunks


CHUNKERS = {chunker.kind: chunker for chunker in (FixedChunker, RecursiveChunker, SemanticChunker)}


def get_chunker(kind: str, size: int, overlap: int) -> FixedChunker:
    return CHUNKERS[kind](size, overlap)


def _pieces(text: str, size: int, separators: list[str]) -> list[str]:
    """Cuts the text into pieces of at most `size` characters at the coarsest separator that works. Each piece keeps
    the separator it ended at, so joining them gives the text back."""
    if len(text) <= size:
        return [text]
    if not separators:
        return [text[i : i + size] for i in range(0, len(text), size)]  # one long word: cut anywhere
    separator, finer = separators[0], separators[1:]
    parts = text.split(separator)
    if len(parts) == 1:
        return _pieces(text, size, finer)
    parts = [part + separator for part in parts[:-1]] + [parts[-1]]
    return [piece for part in parts if part for piece in _pieces(part, size, finer)]


def _merge(pieces: list[str], size: int, overlap: int) -> list[str]:
    """Packs pieces into chunks of up to `size` characters. Each new chunk starts with the last pieces of the one
    before, as many whole pieces as fit in `overlap` characters."""
    chunks, current = [], []
    for piece in pieces:
        if current and sum(map(len, current)) + len(piece) > size:
            chunks.append("".join(current))
            while current and (sum(map(len, current)) > overlap or sum(map(len, current)) + len(piece) > size):
                current.pop(0)
        current.append(piece)
    if current:
        chunks.append("".join(current))
    return chunks


def _sentences(text: str) -> list[str]:
    return [s for part in re.split(r"(?<=[.!?])\s+|\n\s*\n", text) if (s := " ".join(part.split()))]
