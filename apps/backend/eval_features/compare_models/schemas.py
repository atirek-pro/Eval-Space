from typing import Annotated

from pydantic import BaseModel, Field, StringConstraints

Query = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=8000)]
# Only Gemini model ids, e.g. "gemini-3.8-flash"; anything else is refused before reaching Google.
ModelName = Annotated[str, StringConstraints(pattern=r"^gemini-[a-z0-9][a-z0-9.\-]{0,62}$")]
# An OpenRouter model id, "<maker>/<model>[:variant]", e.g. "anthropic/claude-fable-5.2" or "google/gemma-4-31b-it:free".
OpenRouterModel = Annotated[str, StringConstraints(strip_whitespace=True, max_length=100, pattern=r"^[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._:-]*$")]
MAX_RUN_MODELS = 25


class QueryRequest(BaseModel):
    query: Query
    model: ModelName | None = None  # defaults to GEMINI_MODEL


class QueryResponse(BaseModel):
    model: str
    answer: str


class ModelInfo(BaseModel):
    id: str  # pass this as `model` to /eval/query
    display_name: str | None = None
    description: str | None = None
    input_token_limit: int | None = None
    output_token_limit: int | None = None
    supported_actions: list[str] = []
    can_query: bool  # supports generateContent, so /eval/query can use it


class ModelList(BaseModel):
    models: list[ModelInfo]


class ModelAnswer(BaseModel):
    model: str  # OpenRouter model id, e.g. "anthropic/claude-haiku-5.5"
    answer: str | None = None
    error: str | None = None  # set instead of answer when this call failed
    latency_ms: int | None = None


class QuestionResult(BaseModel):
    question: str
    answers: list[ModelAnswer]  # one per model, in the run's model order


class CompareSummary(BaseModel):
    questions: int
    models: int
    calls: int
    succeeded: int
    failed: int
    duration_ms: int


class CompareRequest(BaseModel):
    # where the dataset is stored, as returned by the frontend's upload: datasets/<user id>/<id>.csv
    dataset_key: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]
    # the models to run on, in order (e.g. a Benchmarks domain's top 25); left out, the server's top-models list
    models: list[OpenRouterModel] | None = Field(default=None, min_length=1, max_length=MAX_RUN_MODELS)


class CompareResponse(BaseModel):
    run_id: str
    models: list[str]
    results: list[QuestionResult]  # in the file's question order
    summary: CompareSummary
    result_key: str  # where the results CSV is stored: results/<user id>/<run id>.csv
    result_filename: str  # the name it downloads as


class DownloadLink(BaseModel):
    url: str  # a signed link straight to the file in storage
    expires_in: int  # seconds
