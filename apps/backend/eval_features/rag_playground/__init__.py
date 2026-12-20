"""RAG Playground: data_handling.py checks, stores and loads the user's documents; pdf_readers.py reads PDFs;
chunkers.py cuts them into chunks; embedders.py embeds them; faiss_index.py builds the FAISS index and keeps it in
object storage; retrievers.py searches it; records.py records uploads and indexes in the database; chat.py and sessions.py run chat sessions; evaluation.py
measures a pipeline's retrieval with RAGAS (precision@K, recall@K) against the user's ground truth;
judging.py scores its answers with DeepEval (LLM as a judge, several runs averaged); routes.py has the endpoints, which app.py mounts from
eval_features.rag_playground.routes."""
