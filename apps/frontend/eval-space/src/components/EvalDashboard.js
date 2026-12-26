"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { download } from "@/lib/ragBatch";
import { evalsHref, getRun, runCsv, runDashboard } from "@/lib/ragRuns";

// RAG Playground: the evals dashboard of one saved run (GET /rag/runs/{id}/dashboard). The backend combines the run's
// retrieval evaluation (RAGAS precision/recall@K) and its LLM judgement (DeepEval metrics, each the mean of several
// judge runs) from the database; while either is still running it serves what's done so far, and this page refreshes
// until both have finished.
// Sections: headline numbers; retrieval (at each K, relevance by rank, where the first relevant passage was, per-
// question spread, documents); answers (judge metrics, consistency, answers when retrieval hit or missed); what to look
// at (weakest questions, misses); every question with its flags, scores, answer and passages.
// Charts are plain HTML bars: one hue per series (blue, then orange), values printed beside the marks, a hover tip on
// each bar, and the numbers behind them in the questions list.

const POLL_MS = 3000;
const dateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
const score = (v) => (v == null ? "–" : v.toFixed(2));
const pct = (v) => (v == null ? "–" : `${Math.round(v * 100)}%`);
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
const signInAgain = () => window.location.replace("/signin");

// what each flag on a question means; tone: how bad (critical / warning), always shown with its words
const FLAGS = {
  not_answered: { label: "Not answered", tone: "critical", about: "The pipeline failed to answer it." },
  retrieval_failed: { label: "Retrieval failed", tone: "critical", about: "The retriever couldn't be run for it." },
  retrieval_miss: { label: "Retrieval missed", tone: "critical", about: "None of the top K passages was a reference source." },
  partial_recall: { label: "Partial recall", tone: "warning", about: "Some reference sources weren't in the top K." },
  judge_failed: { label: "Judge failed", tone: "warning", about: "The judge couldn't score it." },
  below_threshold: { label: "A metric below threshold", tone: "warning", about: "At least one judge metric scored under the pass threshold." },
  unfaithful: { label: "Unfaithful", tone: "critical", about: "The answer says things the passages don't support." },
  incorrect: { label: "Incorrect", tone: "critical", about: "The answer doesn't match the expected answer." },
  judge_unsure: { label: "Judge unsure", tone: "warning", about: "The judge's runs disagreed a lot on a score." },
};

const PART_STATUS = {
  running: "still running",
  stopped: "stopped before the end: the scores cover what was done",
  failed: "failed",
  interrupted: "interrupted (the server restarted while it ran): the scores are missing",
};

export default function EvalDashboard({ runId }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [downloading, setDownloading] = useState(false);

  // load, then refresh while an evaluation is still running
  useEffect(() => {
    let live = true;
    let timer = null;
    if (!runId) {
      setError("No run was given. Open a dashboard from the list of eval dashboards."); // eslint-disable-line react-hooks/set-state-in-effect -- a missing id, known at once
      return;
    }
    const load = async () => {
      try {
        const d = await runDashboard(runId);
        if (!live) return;
        setData(d);
        setError("");
        if (!d.complete) timer = setTimeout(load, POLL_MS);
      } catch (err) {
        if (!live) return;
        if (err.status === 401) return signInAgain();
        setError(err.status === 404 ? "This run wasn't found. It may have been deleted, or belong to someone else." : `Couldn't load the dashboard: ${err.message}`);
      }
    };
    load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [runId]);

  const saveCsv = async () => {
    setDownloading(true);
    try {
      const run = await getRun(runId);
      download(`${run.pipeline.name} - ${run.csv_filename.replace(/\.csv$/i, "")} - results.csv`, runCsv(run));
    } catch (err) {
      if (err.status === 401) return signInAgain();
      setError(`Couldn't download the results: ${err.message}`);
    } finally {
      setDownloading(false);
    }
  };

  if (!data) {
    return (
      <div className="rag evaldash">
        <DashHead />
        {error ? (
          <p className="domainrun__notice" role="alert">{error}</p>
        ) : (
          <p className="rag__loading" role="status">
            <span className="run__spinner" aria-hidden="true"></span>
            Loading the dashboard…
          </p>
        )}
      </div>
    );
  }

  const { run, retrieval, judge, overview } = data;
  return (
    <div className="rag evaldash">
      <DashHead pipelineId={run.pipeline_id} />
      <div className="evaldash__scroll">
        <header className="evaldash__intro">
          <div>
            <p className="rag__eyebrow">Evals dashboard</p>
            <h2 className="evaldash__title">
              {run.csv_filename} <span>· {data.label}</span>
            </h2>
            <p className="evaldash__meta">
              <time dateTime={run.created_at}>{dateFormat.format(new Date(run.created_at))}</time> · {plural(overview.questions, "question")} ·{" "}
              <span className="synth__tag ragchat__model" title="Answer model">{run.answer_model}</span>
            </p>
          </div>
          <button type="button" className="btn btn--primary rag__continue evaldash__download" onClick={saveCsv} disabled={downloading}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {downloading ? "Preparing…" : "Download results CSV"}
          </button>
        </header>

        {error && <p className="domainrun__notice" role="alert">{error}</p>}
        <StatusNotes run={run} retrieval={retrieval} judge={judge} complete={data.complete} />

        <Overview data={data} />

        {retrieval && <RetrievalSection retrieval={retrieval} />}
        {judge && <JudgeSection judge={judge} relationship={data.relationship} />}
        {!retrieval && !judge && (
          <p className="evaldash__empty">
            This run has answers but no evaluations: its CSV had no <code>reference_sources</code> column and the LLM judge was switched off. The
            questions and answers are below.
          </p>
        )}

        <Highlights highlights={data.highlights} questions={data.questions} />
        <Questions questions={data.questions} retrieval={retrieval} judge={judge} />
      </div>
    </div>
  );
}

function DashHead({ pipelineId }) {
  return (
    <header className="rag__head">
      <h1 className="rag__title">EVAL DASHBOARD</h1>
      <Link className="ragchat__tool rag__to-list" href={evalsHref(pipelineId)}>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M12.5 8h-9M7 4.5 3.5 8 7 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        All eval dashboards
      </Link>
    </header>
  );
}

// still running, stopped, failed or interrupted: said once, at the top
function StatusNotes({ run, retrieval, judge, complete }) {
  const notes = [];
  if (run.retrieval_status && run.retrieval_status !== "done") {
    const p = retrieval?.progress;
    notes.push({
      key: "r",
      running: run.retrieval_status === "running",
      text: `Retrieval evaluation ${PART_STATUS[run.retrieval_status]}${run.retrieval_status === "running" && p ? ` (${p.done} of ${p.total} questions)` : ""}${retrieval?.error ? `: ${retrieval.error}` : "."}`,
    });
  }
  if (run.judge_status && run.judge_status !== "done") {
    const p = judge?.progress;
    notes.push({
      key: "j",
      running: run.judge_status === "running",
      text: `LLM judgement ${PART_STATUS[run.judge_status]}${run.judge_status === "running" && p ? ` (${p.done_runs} of ${p.total_runs} judge runs)` : ""}${judge?.error ? `: ${judge.error}` : "."}`,
    });
  }
  if (!notes.length) return null;
  return (
    <div className="evaldash__notes" role="status">
      {notes.map((n) => (
        <p key={n.key} className={`evaldash__note${n.running ? " is-running" : ""}`}>
          {n.running && <span className="run__spinner" aria-hidden="true"></span>}
          {n.text}
        </p>
      ))}
      {!complete && <p className="evaldash__note-sub">This page updates by itself until it has finished.</p>}
    </div>
  );
}

// the headline numbers
function Overview({ data }) {
  const { overview } = data;
  const r = overview.retrieval;
  const j = overview.judge;
  const tiles = [
    { label: "Answered", value: overview.answered == null ? "–" : `${overview.answered} / ${overview.questions}`, note: "questions the pipeline answered" },
  ];
  if (r) {
    tiles.push(
      { label: `Precision@${r.k}`, value: score(r.precision), note: "share of the top K passages that were reference sources" },
      { label: `Recall@${r.k}`, value: score(r.recall), note: "share of reference sources found in the top K" },
      { label: `Hit rate@${r.k}`, value: pct(r.hit_rate), note: "questions with a reference source in the top K" },
      { label: "MRR", value: score(r.mrr), note: "1 / rank of the first relevant passage, averaged" },
    );
  }
  if (j) {
    tiles.push(
      { label: "Judge score", value: score(j.overall), note: `mean of every metric, over ${plural(j.judged ?? 0, "answer")}` },
      { label: "Pass rate", value: pct(j.pass_rate), note: `answers whose average judge score is ${data.judge?.threshold ?? 0.5} or more` },
    );
  }
  return (
    <ul className="evaldash__kpis" aria-label="Headline numbers">
      {tiles.map((t) => (
        <li key={t.label} className="evaldash__kpi">
          <span className="evaldash__kpi-label">{t.label}</span>
          <span className="evaldash__kpi-value">{t.value}</span>
          <span className="evaldash__kpi-note">{t.note}</span>
        </li>
      ))}
    </ul>
  );
}

function Card({ title, about, wide, children }) {
  return (
    <section className={`evaldash__card${wide ? " is-wide" : ""}`} aria-label={title}>
      <h4 className="evaldash__card-title">{title}</h4>
      {about && <p className="evaldash__card-about">{about}</p>}
      {children}
    </section>
  );
}

function Legend({ items }) {
  return (
    <p className="dviz__legend">
      {items.map(([label, series]) => (
        <span key={label}>
          <i className={`dviz__swatch is-s${series}`} aria-hidden="true"></i>
          {label}
        </span>
      ))}
    </p>
  );
}

// horizontal bars: rows of [label, value (0..max), shown text, tip]; series: 1 or 2 (its color slot)
function Bars({ rows, max = 1, series = 1 }) {
  return (
    <ul className="dviz__bars">
      {rows.map((r) => (
        <li key={r.key ?? r.label} className="dviz__bar-row">
          <span className="dviz__bar-label" title={r.label}>{r.label}</span>
          <span className="dviz__track">
            {r.value != null && (
              <span className={`dviz__bar is-s${r.series ?? series}`} style={{ width: `${Math.max(0, Math.min(1, r.value / max)) * 100}%` }} data-tip={r.tip ?? r.text}></span>
            )}
          </span>
          <span className="dviz__bar-value">{r.text}</span>
        </li>
      ))}
    </ul>
  );
}

// pairs of bars per group: groups of { label, a, b } with values 0..1; names: [a's, b's]
function PairedBars({ groups, names }) {
  return (
    <>
      <Legend items={[[names[0], 1], [names[1], 2]]} />
      <ul className="dviz__bars is-paired">
        {groups.map((g) => (
          <li key={g.label} className="dviz__pair">
            <span className="dviz__bar-label">{g.label}</span>
            {[["a", 1], ["b", 2]].map(([k, s]) => (
              <span key={k} className="dviz__pair-row">
                <span className="dviz__track">
                  {g[k] != null && <span className={`dviz__bar is-s${s}`} style={{ width: `${Math.max(0, Math.min(1, g[k])) * 100}%` }} data-tip={`${names[s - 1]}: ${score(g[k])}`}></span>}
                </span>
                <span className="dviz__bar-value">{score(g[k])}</span>
              </span>
            ))}
          </li>
        ))}
      </ul>
    </>
  );
}

// vertical columns: a distribution (counts per bucket)
function Columns({ buckets, label }) {
  const max = Math.max(1, ...buckets.map((b) => b.count));
  return (
    <div className="dviz__cols" role="img" aria-label={`${label}: ${buckets.map((b) => `${b.label} ${b.count}`).join(", ")}`}>
      {buckets.map((b) => (
        <div key={b.label} className="dviz__col">
          <span className="dviz__col-value">{b.count}</span>
          <span className="dviz__col-track">
            <span className="dviz__col-bar is-s1" style={{ height: `${(b.count / max) * 100}%` }} data-tip={`${b.label}: ${plural(b.count, "question")}`}></span>
          </span>
          <span className="dviz__col-label">{b.label}</span>
        </div>
      ))}
    </div>
  );
}

const bucketLabel = (b) => `${b.from.toFixed(1)}–${b.to.toFixed(1)}`;

function RetrievalSection({ retrieval }) {
  const { k, at_k, rank_relevance, first_relevant_rank, documents, latency_ms, overview } = retrieval;
  return (
    <section className="evaldash__section" aria-labelledby="evaldash-retrieval">
      <h3 className="evaldash__section-title" id="evaldash-retrieval">
        Retrieval <span>RAGAS · {plural(overview.evaluated, "question")} with reference sources{overview.failed ? ` · ${overview.failed} couldn't be searched` : ""}</span>
      </h3>
      <div className="evaldash__grid">
        <Card title="Precision and recall at each K" about="How the retriever does as it hands the answer model more passages.">
          <PairedBars groups={at_k.map((a) => ({ label: `K = ${a.k}`, a: a.precision, b: a.recall }))} names={["Precision", "Recall"]} />
        </Card>
        <Card title="Relevance by rank" about={`How often the passage at each rank was a reference source (top ${k}).`}>
          <Bars rows={rank_relevance.map((r) => ({ key: r.rank, label: `#${r.rank}`, value: r.relevant_share, text: pct(r.relevant_share), tip: `Rank ${r.rank}: relevant in ${pct(r.relevant_share)} of ${plural(r.questions, "question")}` }))} />
        </Card>
        <Card title="First relevant passage" about="Where each question's first reference passage came, if at all.">
          <Columns
            label="First relevant passage"
            buckets={first_relevant_rank.map((f) => ({ label: f.rank == null ? "none" : `#${f.rank}`, count: f.questions }))}
          />
        </Card>
        <Card title="Per-question precision and recall" about={`How many questions scored in each range, at K = ${k}.`}>
          <div className="evaldash__twin">
            <div>
              <p className="evaldash__mini-title">Precision@{k}</p>
              <Columns label={`Precision@${k} per question`} buckets={retrieval.precision_histogram.map((b) => ({ label: bucketLabel(b), count: b.count }))} />
            </div>
            <div>
              <p className="evaldash__mini-title">Recall@{k}</p>
              <Columns label={`Recall@${k} per question`} buckets={retrieval.recall_histogram.map((b) => ({ label: bucketLabel(b), count: b.count }))} />
            </div>
          </div>
        </Card>
        {documents.length > 0 && (
          <Card title="Documents" about="Which files the retriever brought back, and how often they were the right ones." wide>
            <div className="evaldash__table-wrap">
              <table className="evaldash__table">
                <thead>
                  <tr>
                    <th scope="col">Document</th>
                    <th scope="col">In a top {k}</th>
                    <th scope="col">Relevant</th>
                    <th scope="col">Named in the CSV</th>
                    <th scope="col">Precision</th>
                  </tr>
                </thead>
                <tbody>
                  {documents.map((d) => (
                    <tr key={d.source}>
                      <th scope="row" title={d.source}>{d.source}</th>
                      <td>{d.retrieved}</td>
                      <td>{d.relevant}</td>
                      <td>{d.referenced}</td>
                      <td>{score(d.precision)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}
        {latency_ms.avg != null && (
          <Card title="Retrieval time" about="Searching the index, per question.">
            <dl className="evaldash__stats">
              {[["Average", latency_ms.avg], ["Median", latency_ms.p50], ["95th percentile", latency_ms.p95], ["Slowest", latency_ms.max]].map(([l, v]) => (
                <div key={l}>
                  <dt>{l}</dt>
                  <dd>{v == null ? "–" : `${v.toLocaleString()} ms`}</dd>
                </div>
              ))}
            </dl>
          </Card>
        )}
      </div>
    </section>
  );
}

function JudgeSection({ judge, relationship }) {
  const { metrics, groups, agreement, judge_model_means, threshold, runs } = judge;
  const scored = metrics.filter((m) => m.scored > 0);
  const unscored = metrics.filter((m) => m.scored === 0);
  return (
    <section className="evaldash__section" aria-labelledby="evaldash-judge">
      <h3 className="evaldash__section-title" id="evaldash-judge">
        Answers <span>DeepEval LLM judge · {judge.judge_models.join(", ")} · {plural(runs, "run")} per score · pass at {threshold}</span>
      </h3>
      <div className="evaldash__grid">
        <Card title="Judge metrics" about="Each metric's mean over the answers (each answer's score being the mean of its runs), with its pass rate." wide>
          <Bars
            rows={scored.map((m) => ({
              key: m.name,
              label: m.label,
              value: m.mean,
              text: `${score(m.mean)} · ${pct(m.pass_rate)} pass`,
              tip: `${m.label}: ${score(m.mean)} (min ${score(m.min)}, max ${score(m.max)}) · ${m.description}`,
            }))}
          />
          {unscored.length > 0 && (
            <p className="evaldash__card-about">
              Not scored: {unscored.map((m) => `${m.label}${m.failed ? " (failed)" : " (not applicable)"}`).join(", ")}.
            </p>
          )}
        </Card>
        {groups.some((g) => g.mean != null) && (
          <Card title="By area" about="Answer quality, use of the passages, and safety.">
            <Bars rows={groups.filter((g) => g.mean != null).map((g) => ({ key: g.name, label: g.label, value: g.mean, text: score(g.mean) }))} />
          </Card>
        )}
        <Card title="Judge consistency" about={`How much the judge's ${plural(runs, "run")} disagreed on the same score.`}>
          <dl className="evaldash__stats">
            <div>
              <dt>Average spread</dt>
              <dd>{runs > 1 ? `± ${score(agreement.avg_stdev)}` : "one run"}</dd>
            </div>
            <div>
              <dt>Largest spread</dt>
              <dd>{runs > 1 ? `± ${score(agreement.max_stdev)}` : "–"}</dd>
            </div>
            <div>
              <dt>Unstable scores</dt>
              <dd>
                {agreement.unstable_scores} of {agreement.scores}
              </dd>
            </div>
          </dl>
          {judge_model_means.length > 1 && (
            <Bars rows={judge_model_means.map((m) => ({ key: m.model, label: m.model, value: m.mean, text: score(m.mean) }))} />
          )}
          <p className="evaldash__card-about">Unstable: the runs spread more than ± {agreement.unstable_threshold}.</p>
        </Card>
        {relationship && relationship.when_retrieval_hit.questions > 0 && relationship.when_retrieval_missed.questions > 0 && (
          <Card title="Answers when retrieval hit or missed" about="Judge scores of the questions whose top K had a reference source, and of those that didn't.">
            <PairedBars
              names={[`Hit (${relationship.when_retrieval_hit.questions})`, `Missed (${relationship.when_retrieval_missed.questions})`]}
              groups={[
                ["Judge average", "judge_average"],
                ["Correctness", "correctness"],
                ["Faithfulness", "faithfulness"],
                ["Answer relevancy", "answer_relevancy"],
              ].map(([label, key]) => ({ label, a: relationship.when_retrieval_hit[key], b: relationship.when_retrieval_missed[key] }))}
            />
          </Card>
        )}
      </div>
    </section>
  );
}

function Highlights({ highlights, questions }) {
  const { weakest_questions, retrieval_misses, best_metric, weakest_metric } = highlights;
  const flagged = questions.filter((q) => q.flags.length).length;
  if (!weakest_questions.length && !retrieval_misses.length && !best_metric && !flagged) return null;
  return (
    <section className="evaldash__section" aria-labelledby="evaldash-look">
      <h3 className="evaldash__section-title" id="evaldash-look">What to look at</h3>
      <div className="evaldash__grid">
        {(best_metric || weakest_metric) && (
          <Card title="Strongest and weakest metric">
            <dl className="evaldash__stats">
              {best_metric && (
                <div>
                  <dt>Strongest</dt>
                  <dd>
                    {best_metric.label} · {score(best_metric.mean)}
                  </dd>
                </div>
              )}
              {weakest_metric && (
                <div>
                  <dt>Weakest</dt>
                  <dd>
                    {weakest_metric.label} · {score(weakest_metric.mean)}
                  </dd>
                </div>
              )}
              <div>
                <dt>Flagged questions</dt>
                <dd>
                  {flagged} of {questions.length}
                </dd>
              </div>
            </dl>
          </Card>
        )}
        {weakest_questions.length > 0 && (
          <Card title="Lowest judge scores">
            <ol className="evaldash__weak">
              {weakest_questions.map((w) => (
                <li key={w.number}>
                  <a href={`#q-${w.number}`}>
                    <span className="evaldash__qnum">{w.number}</span>
                    <span className="evaldash__weak-text">{w.question}</span>
                    <span className="evaldash__score">{score(w.judge_average)}</span>
                  </a>
                </li>
              ))}
            </ol>
          </Card>
        )}
        {retrieval_misses.length > 0 && (
          <Card title="Retrieval misses" about="No reference source in the top K: the answer model never saw the right passage.">
            <p className="evaldash__misses">
              {retrieval_misses.map((n) => (
                <a key={n} href={`#q-${n}`} className="evaldash__qnum is-link">
                  {n}
                </a>
              ))}
            </p>
          </Card>
        )}
      </div>
    </section>
  );
}

function Flag({ name }) {
  const f = FLAGS[name] ?? { label: name, tone: "warning", about: "" };
  return (
    <span className={`evaldash__flag is-${f.tone}`} title={f.about}>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        {f.tone === "critical" ? (
          <path d="M8 2.5 14 13.5H2zM8 7v3M8 11.8v.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        ) : (
          <path d="M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM8 5v3.5M8 10.8v.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        )}
      </svg>
      {f.label}
    </span>
  );
}

function Questions({ questions, retrieval, judge }) {
  const [show, setShow] = useState("all");
  const counts = {};
  for (const q of questions) for (const f of q.flags) counts[f] = (counts[f] ?? 0) + 1;
  const shown = questions.filter((q) => show === "all" || (show === "flagged" ? q.flags.length : q.flags.includes(show)));
  const k = retrieval?.k;
  const labels = Object.fromEntries((judge?.metrics ?? []).map((m) => [m.name, m.label]));
  return (
    <section className="evaldash__section" aria-labelledby="evaldash-questions">
      <h3 className="evaldash__section-title" id="evaldash-questions">
        Questions <span>{plural(questions.length, "question")}</span>
      </h3>
      <div className="evaldash__filters" role="group" aria-label="Show">
        {[["all", "All", questions.length], ["flagged", "Flagged", questions.filter((q) => q.flags.length).length], ...Object.keys(FLAGS).filter((f) => counts[f]).map((f) => [f, FLAGS[f].label, counts[f]])].map(
          ([key, label, n]) => (
            <button key={key} type="button" className={`evaldash__chip${show === key ? " is-on" : ""}`} aria-pressed={show === key} onClick={() => setShow(key)}>
              {label} <span>{n}</span>
            </button>
          ),
        )}
      </div>
      <ol className="evaldash__questions">
        {shown.map((q) => (
          <li key={q.number} id={`q-${q.number}`} className="evaldash__q">
            <details>
              <summary>
                <span className="evaldash__qnum">{q.number}</span>
                <span className="evaldash__q-text">{q.question}</span>
                <span className="evaldash__q-scores">
                  {q.retrieval && !q.retrieval.error && (
                    <>
                      <span className="evaldash__score" title={`Precision@${k}`}>P {score(q.retrieval.precision)}</span>
                      <span className="evaldash__score" title={`Recall@${k}`}>R {score(q.retrieval.recall)}</span>
                    </>
                  )}
                  {q.judge && <span className="evaldash__score is-judge" title="Average judge score">J {score(q.judge.average)}</span>}
                </span>
                {q.flags.length > 0 && (
                  <span className="evaldash__flags">
                    {q.flags.map((f) => (
                      <Flag key={f} name={f} />
                    ))}
                  </span>
                )}
              </summary>
              <div className="evaldash__q-body">
                {q.expected_answer && (
                  <p className="evaldash__q-line">
                    <b>Expected</b> {q.expected_answer}
                  </p>
                )}
                {q.answer != null ? (
                  <p className="evaldash__q-line evaldash__answer">
                    <b>Answer</b> {q.answer}
                  </p>
                ) : (
                  <p className="evaldash__q-line batch__error">
                    <b>Not answered</b> {q.answer_error}
                  </p>
                )}
                {q.retrieval && (
                  <div className="evaldash__q-block">
                    <p className="evaldash__q-line">
                      <b>Reference sources</b> {q.retrieval.references.join("; ")}
                    </p>
                    {q.retrieval.error ? (
                      <p className="evaldash__q-line batch__error">Retrieval failed: {q.retrieval.error}</p>
                    ) : (
                      <ol className="evaldash__passages" aria-label={`Top ${k} passages`}>
                        {q.retrieval.retrieved.map((p) => (
                          <li key={p.rank} className={p.relevant ? "is-relevant" : undefined}>
                            <span className="evaldash__qnum">#{p.rank}</span>
                            <span className="evaldash__passage-src">
                              {p.source} p.{p.page}
                              {p.kind !== "text" ? ` · ${p.kind}` : ""}
                            </span>
                            <span className="evaldash__passage-mark">{p.relevant ? "✓ reference" : "not a reference"}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                )}
                {q.judge && (
                  <ul className="batch__judge-list">
                    {Object.entries(q.judge.scores)
                      .filter(([, s]) => s.applicable)
                      .map(([name, s]) => (
                        <li key={name} className="batch__judge-item">
                          <p className="batch__judge-head">
                            <span className="batch__judge-name">{labels[name] ?? name}</span>
                            {s.mean == null ? (
                              <span className="batch__error">{s.error ?? "Not scored"}</span>
                            ) : (
                              <>
                                <span className="batch__score">{score(s.mean)}</span>
                                <span className="batch__hits">
                                  {s.runs && s.runs.length > 1 ? `± ${score(s.stdev)} · runs ${s.runs.map((x) => (x == null ? "failed" : score(x))).join(" · ")}` : ""}
                                </span>
                              </>
                            )}
                          </p>
                          {s.reason && <p className="batch__judge-reason">{s.reason}</p>}
                        </li>
                      ))}
                  </ul>
                )}
              </div>
            </details>
          </li>
        ))}
      </ol>
    </section>
  );
}
