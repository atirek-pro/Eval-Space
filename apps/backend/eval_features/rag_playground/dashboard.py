"""RAG Playground evals dashboard: one run's retrieval evaluation (evaluation.py, RAGAS precision@K / recall@K) and
answer judgement (judging.py, DeepEval LLM-as-a-judge), combined into what a dashboard shows. routes.py serves it as
GET /rag/runs/{id}/dashboard.

It's computed on each request from the two results as plain dicts (evaluation.stored_dict / judging.stored_dict):
the live jobs' while they run, the copies saved in rag_eval_runs once they've finished, so a saved run's dashboard
looks the same days later. Either can be missing (a CSV without reference_sources has no retrieval evaluation; the
judge can be switched off) or unfinished: its sections are then null, or cover what's done so far.

What it adds to the two APIs' own summaries:
- retrieval: F1, hit rate and MRR at K besides precision and recall; how often each rank holds a relevant passage; where
  the first relevant passage was; score histograms; per-document hit counts; search latency percentiles
- judge: each metric's spread between runs (how much the judge disagreed with itself), min/max, histogram and pass
  rate; the metrics grouped (answer, context, safety); per-judge-model means; the scores the judge was unsure about
- both: the questions joined across the two (by question text, in the CSV's order), each with its flags; how the
  answers scored when retrieval found the reference sources versus when it missed; the weakest metric and questions
"""
import statistics
from datetime import datetime, timezone

from .evaluation import BadPlace, Place, parse_place
from .judging import METRICS, THRESHOLD

BINS = 5  # histogram buckets over 0..1
UNSTABLE_STDEV = 0.15  # a question's metric whose runs spread more than this: the judge wasn't sure
WEAKEST = 5  # questions listed as the weakest
GROUPS = {  # the judge's metrics, grouped for the dashboard
    "answer": ("Answer", ("answer_relevancy", "faithfulness", "correctness", "answer_quality")),
    "context": ("Retrieved context", ("contextual_relevancy", "contextual_precision", "contextual_recall")),
    "safety": ("Safety", ("bias", "toxicity")),
}


def _mean(values) -> float | None:
    values = [v for v in values if v is not None]
    return round(statistics.fmean(values), 4) if values else None


def _share(part: int, whole: int) -> float | None:
    return round(part / whole, 4) if whole else None


def _histogram(values) -> list[dict]:
    """Counts in BINS equal buckets over 0..1 (1.0 goes in the last)."""
    counts = [0] * BINS
    for v in values:
        if v is not None:
            counts[min(int(v * BINS), BINS - 1)] += 1
    return [{"from": round(i / BINS, 2), "to": round((i + 1) / BINS, 2), "count": c} for i, c in enumerate(counts)]


def _percentile(values: list[float], p: float) -> int | None:
    if not values:
        return None
    ordered = sorted(values)
    return round(ordered[min(len(ordered) - 1, max(0, round(p / 100 * len(ordered)) - 1))])


def _f1(precision: float | None, recall: float | None) -> float | None:
    if precision is None or recall is None:
        return None
    return round(2 * precision * recall / (precision + recall), 4) if precision + recall else 0.0


def _key(question: str) -> str:
    return " ".join(question.lower().split())


# --- retrieval ---


def _retrieval_row(row: dict, k: int) -> dict:
    """One question's retrieval at K: its scores, where the first relevant passage was, and the top K passages."""
    top = row["retrieved"][:k]
    first = next((p["rank"] for p in top if p["relevant"]), None)
    at = (row["scores"] or {}).get(str(k)) or {}
    return {
        "references": row["references"],
        "precision": at.get("precision"),
        "recall": at.get("recall"),
        "f1": _f1(at.get("precision"), at.get("recall")),
        "hit": first is not None if row["scores"] else None,
        "first_relevant_rank": first,
        "relevant_in_top_k": sum(1 for p in top if p["relevant"]),
        "retrieved": top,
        "retrieval_ms": row["retrieval_ms"],
        "error": row["error"],
        "scores_at_k": row["scores"],
    }


def _place(reference: str) -> Place | None:
    try:
        return parse_place(reference)
    except BadPlace:
        return None


def retrieval_section(data: dict) -> dict:
    """data: evaluation.stored_dict (as_dict with rows, plus the index's documents)."""
    ks = data["ks"]
    k = max(ks)
    rows = [r for r in data["rows"] if r["scores"]]  # scored (not failed, not still running)

    at_k = []
    for n in ks:
        scores = [r["scores"][str(n)] for r in rows]
        hits = sum(1 for r in rows if any(p["relevant"] for p in r["retrieved"][:n]))
        at_k.append({
            "k": n,
            "precision": _mean(s["precision"] for s in scores),
            "recall": _mean(s["recall"] for s in scores),
            "f1": _mean(_f1(s["precision"], s["recall"]) for s in scores),
            "hit_rate": _share(hits, len(rows)),
        })

    firsts = [next((p["rank"] for p in r["retrieved"][:k] if p["relevant"]), None) for r in rows]
    rank_relevance = []
    for rank in range(1, k + 1):
        at_rank = [r["retrieved"][rank - 1] for r in rows if len(r["retrieved"]) >= rank]
        rank_relevance.append({"rank": rank, "relevant_share": _share(sum(p["relevant"] for p in at_rank), len(at_rank)), "questions": len(at_rank)})

    # every document in the pipeline's index: how often it was retrieved, relevant, and named in the ground truth
    documents = {source: {"retrieved": 0, "relevant": 0, "referenced": 0} for source in data.get("documents") or []}
    for r in rows:
        for place in filter(None, map(_place, r["references"])):
            for source, d in documents.items():
                if Place(place.file).matches(source, 0):  # the file, whatever the page
                    d["referenced"] += 1
        for p in r["retrieved"][:k]:
            d = documents.setdefault(p["source"].strip().replace("\\", "/").strip("/").lower(), {"retrieved": 0, "relevant": 0, "referenced": 0})
            d["retrieved"] += 1
            d["relevant"] += p["relevant"]
    latencies = [r["retrieval_ms"] for r in data["rows"] if r["retrieval_ms"] is not None]
    head = next(a for a in at_k if a["k"] == k)
    return {
        "status": data["status"],
        "error": data.get("error"),
        "k": k,
        "ks": list(ks),
        "progress": data["progress"],
        "overview": {
            **{name: head[name] for name in ("precision", "recall", "f1", "hit_rate")},
            "mrr": _mean(1 / f if f else 0.0 for f in firsts) if rows else None,
            "evaluated": len(rows),
            "failed": data["summary"]["failed"],
        },
        "at_k": at_k,
        "rank_relevance": rank_relevance,  # how often the passage at each rank is in the reference sources
        "first_relevant_rank": [{"rank": n, "questions": firsts.count(n)} for n in range(1, k + 1)]
        + [{"rank": None, "questions": firsts.count(None)}],  # None: no relevant passage in the top K
        "precision_histogram": _histogram(r["scores"][str(k)]["precision"] for r in rows),
        "recall_histogram": _histogram(r["scores"][str(k)]["recall"] for r in rows),
        "documents": sorted(
            ({"source": s, **d, "precision": _share(d["relevant"], d["retrieved"])} for s, d in documents.items()),
            key=lambda d: (-d["retrieved"], -d["referenced"], d["source"]),
        ),
        "latency_ms": {"avg": round(statistics.fmean(latencies)) if latencies else None, "p50": _percentile(latencies, 50),
                       "p95": _percentile(latencies, 95), "max": max(latencies) if latencies else None},
    }


# --- the judge ---


def _judge_row(metric_names: list[str], row: dict, threshold: float) -> dict:
    scores = {}
    for name in metric_names:
        s = row["scores"].get(name)
        if s is None:  # not judged yet
            continue
        if not s.get("applicable", True):
            scores[name] = {"applicable": False}
            continue
        runs = s.get("runs") or []
        scores[name] = {
            "applicable": True,
            "mean": s["mean"],
            "stdev": s["stdev"],
            "min": s["min"],
            "max": s["max"],
            "runs": [r["score"] for r in runs],
            "judge_models": [r["judge_model"] for r in runs],
            "reason": next((r.get("reason") for r in runs if r.get("reason")), None),
            "error": s.get("error"),
        }
    means = [v["mean"] for v in scores.values() if v.get("mean") is not None]
    return {"average": _mean(means), "passed": sum(1 for m in means if m >= threshold), "scored": len(means), "scores": scores}


def judge_section(data: dict) -> dict:
    """data: judging.stored_dict (as_dict with rows, each with its answer and expected answer)."""
    threshold = data.get("threshold", THRESHOLD)
    names = data["metrics"]
    metrics = []
    for name in names:
        results = [r["scores"].get(name) for r in data["rows"]]
        scored = [s for s in results if s and s.get("mean") is not None]
        means = [s["mean"] for s in scored]
        stdevs = [s["stdev"] for s in scored]
        spec = METRICS.get(name)
        metrics.append({
            "name": name,
            "label": spec.label if spec else name,
            "description": spec.description if spec else "",
            "group": next(g for g, (_, members) in GROUPS.items() if name in members),
            "mean": _mean(means),
            "min": min(means) if means else None,
            "max": max(means) if means else None,
            "avg_stdev": _mean(stdevs),
            "max_stdev": max(stdevs) if stdevs else None,
            "pass_rate": _share(sum(1 for m in means if m >= threshold), len(means)),
            "scored": len(scored),
            "not_applicable": sum(1 for s in results if s and not s.get("applicable", True)),
            "failed": sum(1 for s in results if s and s.get("applicable") and s.get("mean") is None),
            "histogram": _histogram(means),
        })
    by_name = {m["name"]: m for m in metrics}

    groups = []
    for group, (label, members) in GROUPS.items():
        present = [n for n in members if n in by_name]
        if present:
            groups.append({"name": group, "label": label, "metrics": present, "mean": _mean(by_name[n]["mean"] for n in present)})

    per_model: dict[str, list[float]] = {}
    spreads = []
    for row in data["rows"]:
        for s in row["scores"].values():
            if s.get("mean") is not None:
                spreads.append(s["stdev"])
            for r in s.get("runs") or []:
                if r["score"] is not None:
                    per_model.setdefault(r["judge_model"], []).append(r["score"])
    rows = [_judge_row(names, r, threshold) for r in data["rows"]]
    averages = [r["average"] for r in rows if r["average"] is not None]
    means = [m["mean"] for m in metrics if m["mean"] is not None]
    return {
        "status": data["status"],
        "error": data.get("error"),
        "threshold": threshold,
        "judge_models": data["judge_models"],
        "runs": data["runs"],
        "temperature": data["temperature"],
        "progress": {"total_runs": data["progress"]["total_runs"], "done_runs": data["progress"]["done_runs"]},
        "overview": {
            "overall": _mean(means),
            "pass_rate": _share(sum(1 for a in averages if a >= threshold), len(averages)),  # questions whose average passes
            "avg_run_spread": _mean(spreads),
            "judged": len(averages),
            **{f"{g['name']}_score": g["mean"] for g in groups},
        },
        "metrics": metrics,
        "groups": groups,
        "agreement": {  # the judge's consistency across runs of the same question and metric
            "avg_stdev": _mean(spreads),
            "max_stdev": max(spreads) if spreads else None,
            "unstable_threshold": UNSTABLE_STDEV,
            "unstable_scores": sum(1 for s in spreads if s > UNSTABLE_STDEV),
            "scores": len(spreads),
        },
        "judge_model_means": [{"model": m, "mean": _mean(v), "runs": len(v)} for m, v in per_model.items()],
        "_rows": rows,  # joined into the questions below, then dropped
    }


# --- both together ---


def _join(eval_rows: list[dict], judge_rows: list[dict], answers: list[dict] | None):
    """Lines the rows up by question: -> [(number or None, answered row, retrieval row, judge row)].
    With the run's answers (every CSV question, numbered) or when every row has a number: by number, in the CSV's
    order. Otherwise by question text, merging the two lists in order (a question asked twice pairs its first time with
    the first, and so on)."""
    numbered = all(r.get("number") for r in eval_rows) and all(r.get("number") for r in judge_rows)
    if answers is not None or numbered:
        by_answer = {a["number"]: a for a in answers or []}
        by_eval = {r["number"]: r for r in eval_rows if r.get("number")}
        by_judge = {r["number"]: r for r in judge_rows if r.get("number")}
        if len(by_eval) == len(eval_rows) and len(by_judge) == len(judge_rows):  # every row numbered, no number twice
            numbers = sorted(by_answer.keys() | by_eval.keys() | by_judge.keys())
            return [(n, by_answer.get(n), by_eval.get(n), by_judge.get(n)) for n in numbers]

    def keyed(rows):
        seen: dict[str, int] = {}
        out = []
        for r in rows:
            k = _key(r["question"])
            seen[k] = seen.get(k, 0) + 1
            out.append(((k, seen[k]), r))
        return out

    left, right = keyed(eval_rows), keyed(judge_rows)
    in_left, in_right = {k for k, _ in left}, {k for k, _ in right}
    pairs, i, n = [], 0, 0
    while i < len(left) or n < len(right):
        if i < len(left) and n < len(right) and left[i][0] == right[n][0]:  # the same question in both
            pairs.append((left[i][1], right[n][1]))
            i, n = i + 1, n + 1
        elif n == len(right) or (i < len(left) and left[i][0] not in in_right):  # only measured for retrieval
            pairs.append((left[i][1], None))
            i += 1
        elif i == len(left) or right[n][0] not in in_left:  # only judged
            pairs.append((None, right[n][1]))
            n += 1
        else:  # out of order (not expected): keep the retrieval one first
            pairs.append((left[i][1], None))
            i += 1
    return [(None, None, left_row, right_row) for left_row, right_row in pairs]


def _flags(answered: dict | None, retrieval: dict | None, judge: dict | None, threshold: float) -> list[str]:
    flags = []
    if answered and answered.get("error"):
        flags.append("not_answered")  # the pipeline failed to answer it
    if retrieval:
        if retrieval["error"]:
            flags.append("retrieval_failed")
        elif retrieval["hit"] is False:
            flags.append("retrieval_miss")  # none of the top K passages is in the reference sources
        elif retrieval["recall"] is not None and retrieval["recall"] < 1:
            flags.append("partial_recall")  # some reference sources weren't retrieved
    if judge:
        scores = judge["scores"]
        if any(v.get("error") for v in scores.values()):
            flags.append("judge_failed")
        if any(v.get("mean") is not None and v["mean"] < threshold for v in scores.values()):
            flags.append("below_threshold")
        if (scores.get("faithfulness") or {}).get("mean") is not None and scores["faithfulness"]["mean"] < threshold:
            flags.append("unfaithful")  # claims not supported by the passages
        if (scores.get("correctness") or {}).get("mean") is not None and scores["correctness"]["mean"] < threshold:
            flags.append("incorrect")
        if any((v.get("stdev") or 0) > UNSTABLE_STDEV for v in scores.values()):
            flags.append("judge_unsure")
    return flags


def _when(questions: list[dict], hit: bool) -> dict:
    chosen = [q for q in questions if q["retrieval"] and q["retrieval"]["hit"] is hit and q["judge"]]
    def metric(name):
        return _mean((q["judge"]["scores"].get(name) or {}).get("mean") for q in chosen)
    return {"questions": len(chosen), "judge_average": _mean(q["judge"]["average"] for q in chosen),
            "correctness": metric("correctness"), "faithfulness": metric("faithfulness"), "answer_relevancy": metric("answer_relevancy")}


def build(retrieval_data: dict | None, judge_data: dict | None, answers: list[dict] | None = None, run: dict | None = None) -> dict:
    """retrieval_data: evaluation.stored_dict; judge_data: judging.stored_dict (either None when there isn't one);
    answers: the run's answered questions (rag_eval_runs.answers), so every CSV question is listed; run: the run's
    own details, returned as they are."""
    retrieval = retrieval_section(retrieval_data) if retrieval_data else None
    judge = judge_section(judge_data) if judge_data else None
    threshold = judge["threshold"] if judge else THRESHOLD
    k = retrieval["k"] if retrieval else None
    eval_rows = retrieval_data["rows"] if retrieval_data else []
    judge_rows = judge_data["rows"] if judge_data else []
    judged = dict(zip(map(id, judge_rows), judge.pop("_rows"))) if judge else {}

    questions = []
    for position, (number, answered, er, jr) in enumerate(_join(eval_rows, judge_rows, answers), 1):
        r = _retrieval_row(er, k) if er else None
        jd = judged[id(jr)] if jr is not None else None
        first = answered or er or jr
        questions.append({
            "number": number or position,
            "question": first["question"],
            "expected_answer": (answered or {}).get("expected_answer") or (jr or {}).get("expected"),
            "answer": (answered or {}).get("answer") or (jr or {}).get("answer"),
            "answer_error": (answered or {}).get("error"),
            "retrieval": r,
            "judge": jd,
            "flags": _flags(answered, r, jd, threshold),
        })

    relationship = None
    if retrieval and judge:
        relationship = {"when_retrieval_hit": _when(questions, True), "when_retrieval_missed": _when(questions, False)}

    highlights = {"weakest_questions": [], "retrieval_misses": [], "best_metric": None, "weakest_metric": None}
    if judge:
        ranked = sorted((q for q in questions if q["judge"] and q["judge"]["average"] is not None), key=lambda q: q["judge"]["average"])
        highlights["weakest_questions"] = [{"number": q["number"], "question": q["question"], "judge_average": q["judge"]["average"]} for q in ranked[:WEAKEST]]
        scored = [m for m in judge["metrics"] if m["mean"] is not None]
        if scored:
            best, weakest = max(scored, key=lambda m: m["mean"]), min(scored, key=lambda m: m["mean"])
            highlights["best_metric"] = {"name": best["name"], "label": best["label"], "mean": best["mean"]}
            highlights["weakest_metric"] = {"name": weakest["name"], "label": weakest["label"], "mean": weakest["mean"]}
    highlights["retrieval_misses"] = [q["number"] for q in questions if "retrieval_miss" in q["flags"]]

    statuses = [x["status"] for x in (retrieval, judge) if x]
    return {
        "run": run,
        "label": (run or {}).get("pipeline_name") or (judge_data or {}).get("label"),
        "generated_at": datetime.now(timezone.utc),
        "complete": "running" not in statuses,  # False while either evaluation is still running: poll again
        "evaluation_id": (retrieval_data or {}).get("id"),
        "judgement_id": (judge_data or {}).get("id"),
        "overview": {
            "questions": len(questions),
            "answered": sum(1 for q in questions if q["answer"]) if answers is not None else None,
            "retrieval": {"k": k, **retrieval["overview"]} if retrieval else None,
            "judge": judge["overview"] if judge else None,
        },
        "retrieval": retrieval,
        "judge": judge,
        "relationship": relationship,  # how the answers scored when retrieval found the sources vs. when it missed
        "highlights": highlights,
        "questions": questions,
    }
