"use client";

import { useEffect, useRef, useState } from "react";

import DomainRunDialog from "@/components/DomainRunDialog";
import {
  CAPABILITIES,
  DOMAINS,
  ModelgrepError,
  PAGE_SIZE,
  RUN_TOP_N,
  cellSource,
  displayName,
  domainSources,
  fetchLeaderboard,
  formatValue,
  valueOf,
} from "@/lib/modelgrep";

// Benchmarks: a leaderboard per domain, from modelgrep.com (called from the browser; see lib/modelgrep.js).
// Pick a domain to see what it measures, what its scores are built from, and a table with every field about that
// domain, then the model's price, speed and details. The table scrolls sideways with the rank and model pinned on
// the left. Each domain also offers to run its top models on the user's own questions (DomainRunDialog).

const usd = (n) => (n == null ? "—" : n === 0 ? "Free" : `$${n < 1 ? n.toFixed(2) : n % 1 ? n.toFixed(2) : n}`);

function tokens(n) {
  if (!n) return "—";
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function speed(n) {
  return n ? `${Math.round(n)} tok/s` : "—";
}

function latency(ms) {
  if (ms == null) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function uptime(v) {
  return v == null ? "—" : `${+v.toFixed(1)}%`;
}

// "2025-07-22" -> "Jul 22, 2025"
function released(d) {
  if (!d) return "—";
  const date = new Date(`${d}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return d;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

// The columns after a domain's own, the same for every domain: [group, label, hint, cell]
const INFO_COLUMNS = [
  ["Cost", "Price in / out", "USD per million input / output tokens", (m) => `${usd(m.pricing?.input)} / ${usd(m.pricing?.output)}`],
  ["Speed", "Speed", "Output tokens per second", (m) => speed(m.performance?.throughput_tps)],
  ["Speed", "Latency", "Time to first token", (m) => latency(m.performance?.latency_ms)],
  ["Speed", "Uptime", "Share of requests served", (m) => uptime(m.performance?.uptime)],
  ["Model", "Context", "Context window, tokens", (m) => tokens(m.context_length)],
  ["Model", "Capabilities", "What the model supports", null],
  ["Model", "Released", "Release date", (m) => released(m.release_date)],
];

const INFO_GROUPS = INFO_COLUMNS.reduce((acc, [g]) => {
  if (acc.length && acc.at(-1).name === g) acc.at(-1).span += 1;
  else acc.push({ name: g, span: 1 });
  return acc;
}, []);

const CHIPS_SHOWN = 3;

// Page numbers to show: all of them when there are few, otherwise the first, the last and the ones around the
// current page, with gaps ("…") between, e.g. 1 … 4 5 6 … 10.
function pageItems(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const keep = new Set([1, total, current - 1, current, current + 1]);
  if (current <= 3) [2, 3, 4].forEach((n) => keep.add(n));
  if (current >= total - 2) [total - 3, total - 2, total - 1].forEach((n) => keep.add(n));
  const pages = [...keep].filter((n) => n >= 1 && n <= total).sort((a, b) => a - b);
  const items = [];
  pages.forEach((n, i) => {
    if (i && n - pages[i - 1] > 1) items.push(`gap-${n}`);
    items.push(n);
  });
  return items;
}

// bar length: 0–100 scores against 100; others (an index, Elo) against the range shown
function barWidth(v, column, range) {
  if (v == null) return 0;
  if (column.kind === "score") return Math.max(2, Math.min(100, v));
  const { min, max } = range;
  if (max <= min) return 100;
  return Math.max(6, ((v - min) / (max - min)) * 100);
}

function Cell({ model, domain, column, range }) {
  const v = valueOf(model, column);
  const title = v == null ? undefined : cellSource(model, domain, column);
  if (column.key === "main") {
    return (
      <td data-col={column.key} className="bench__num bench__scorecell is-sorted" title={title}>
        <span className="bench__score">
          <span className="bench__bar" aria-hidden="true">
            <span style={{ width: `${barWidth(v, column, range)}%` }}></span>
          </span>
          <span className={`bench__value${v == null ? " is-empty" : ""}`}>{formatValue(v, column)}</span>
        </span>
      </td>
    );
  }
  if (column.kind === "chips") {
    return (
      <td data-col={column.key} className="bench__chips-cell" title={v ? v.join(", ") : undefined}>
        {v ? (
          <span className="bench__caps">
            {v.slice(0, CHIPS_SHOWN).map((c) => (
              <span key={c} className="bench__cap bench__cap--source">{c}</span>
            ))}
            {v.length > CHIPS_SHOWN && <span className="bench__more">+{v.length - CHIPS_SHOWN}</span>}
          </span>
        ) : (
          <span className="is-empty">—</span>
        )}
      </td>
    );
  }
  return (
    <td data-col={column.key} className={`bench__scorecell${column.kind === "category" ? "" : " bench__num"}`} title={title}>
      <span className={v == null ? "is-empty" : undefined}>{formatValue(v, column)}</span>
    </td>
  );
}

export default function BenchmarkBoard() {
  const [domain, setDomain] = useState(DOMAINS[0]);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState(""); // the query, once typing pauses
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState(1);
  const [state, setState] = useState({ status: "loading", rows: [], total: 0, error: "" });
  const [running, setRunning] = useState(false); // the "run top models on your data" dialog is open
  const tableRef = useRef(null);

  // search once typing pauses, not on every key; a new search starts at page 1
  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(query);
      setPage(1);
    }, 350);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    let current = true; // ignore answers for a page, domain or search no longer shown
    fetchLeaderboard({ domain: domain.key, q: search, offset: (page - 1) * PAGE_SIZE })
      .then(({ models, meta }) => {
        if (!current) return;
        setState({ status: "ready", rows: models, total: meta.total ?? models.length, error: "" });
        tableRef.current?.scrollTo({ top: 0 });
      })
      .catch((err) => {
        if (!current) return;
        setState({ status: "error", rows: [], total: 0, error: err instanceof ModelgrepError ? err.message : "Something went wrong." });
      });
    return () => {
      current = false;
    };
  }, [domain, search, page, attempt]);

  // a new domain has new columns: start the table at its left edge
  useEffect(() => {
    tableRef.current?.scrollTo({ left: 0 });
  }, [domain]);

  const pickDomain = (d) => {
    if (d.key === domain.key) return;
    setState((s) => ({ ...s, status: "loading" }));
    setDomain(d);
    setPage(1);
  };

  // pages, worked out before the handlers below use them
  const totalPages = Math.max(1, Math.ceil(state.total / PAGE_SIZE));
  const first = (page - 1) * PAGE_SIZE;

  const goTo = (n) => {
    if (n === page || n < 1 || n > totalPages) return;
    setState((s) => ({ ...s, status: "loading" }));
    setPage(n);
  };

  const onSearch = (value) => {
    setQuery(value);
    setState((s) => ({ ...s, status: "loading" }));
  };

  const retry = () => {
    setState((s) => ({ ...s, status: "loading", error: "" }));
    setAttempt((a) => a + 1);
  };

  const main = domain.columns[0];
  const scores = state.rows.map((m) => valueOf(m, main)).filter((v) => v != null);
  const range = { min: Math.min(...scores), max: Math.max(...scores) };
  const sources = domainSources(domain, state.rows);
  const columnCount = 2 + domain.columns.length + INFO_COLUMNS.length;

  return (
    <div className="bench">
      <header className="bench__head">
        <div>
          <h1 className="bench__title">Benchmarks</h1>
          <p className="bench__lead">Pick a domain to see its leaderboard and every benchmark behind it.</p>
        </div>
      </header>

      <div className="bench__controls">
        <div className="bench__domains" role="group" aria-label="Domain">
          {DOMAINS.map((d) => (
            <button
              key={d.key}
              type="button"
              className={`cap__button bench__domain${d.key === domain.key ? " is-active" : ""}`}
              aria-pressed={d.key === domain.key}
              onClick={() => pickDomain(d)}
            >
              {d.label}
            </button>
          ))}
        </div>
        <label className="bench__search">
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <circle cx="9" cy="9" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
            <path d="m13.2 13.2 3.3 3.3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
          <span className="sr-only">Search models</span>
          <input type="search" placeholder="Search models…" value={query} onChange={(e) => onSearch(e.target.value)} />
        </label>
      </div>

      <section className="bench__about" aria-labelledby="bench-domain-title">
        <div className="bench__about-text">
          <h2 className="bench__about-title" id="bench-domain-title">{domain.label}</h2>
          <p className="bench__about-line">
            {domain.about} Ranked by <strong>{main.label}</strong>.
          </p>
          {sources.length > 0 && (
            <p className="bench__about-from">
              <span>{domain.source ? "Source" : "Built from"}</span>
              {sources.slice(0, 6).map((c) => (
                <span key={c} className="bench__cap bench__cap--source">{c}</span>
              ))}
              {sources.length > 6 && <span className="bench__more">+{sources.length - 6}</span>}
            </p>
          )}
        </div>
        <button type="button" className="btn btn--primary bench__run" onClick={() => setRunning(true)}>
          Run top {RUN_TOP_N} {domain.label} models on your data
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </section>

      <div className="bench__table-wrap" aria-busy={state.status === "loading"} ref={tableRef}>
        {state.status === "error" ? (
          <div className="bench__state" role="alert">
            <p>{state.error}</p>
            <button type="button" className="btn btn--secondary btn--sm" onClick={retry}>Try again</button>
          </div>
        ) : state.status === "ready" && state.rows.length === 0 ? (
          <div className="bench__state">
            <p>No models match{search ? ` "${search}"` : ""}.</p>
            {search && (
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => onSearch("")}>Clear search</button>
            )}
          </div>
        ) : (
          <table className={`bench__table${state.status === "loading" ? " is-loading" : ""}`}>
            <thead>
              <tr className="bench__groups">
                <th colSpan={2} className="bench__pin bench__pin-rank" aria-hidden="true"></th>
                <th colSpan={domain.columns.length} scope="colgroup" className="bench__group-domain">{domain.label}</th>
                {INFO_GROUPS.map((g) => (
                  <th key={g.name} colSpan={g.span} scope="colgroup">{g.name}</th>
                ))}
              </tr>
              <tr className="bench__cols">
                <th scope="col" className="bench__rank bench__pin bench__pin-rank">#</th>
                <th scope="col" className="bench__pin bench__pin-model">Model</th>
                {domain.columns.map((c) => (
                  <th
                    key={c.key}
                    scope="col"
                    title={c.hint}
                    className={`bench__scorehead${c.kind === "chips" || c.kind === "category" ? "" : " bench__num"}${c.key === "main" ? " is-sorted" : ""}`}
                    aria-sort={c.key === "main" ? "descending" : undefined}
                  >
                    {c.label}
                  </th>
                ))}
                {INFO_COLUMNS.map(([, label, hint]) => (
                  <th key={label} scope="col" title={hint} className={label === "Capabilities" ? "" : "bench__num"}>
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {state.status === "loading" && state.rows.length === 0
                ? Array.from({ length: 8 }, (_, i) => (
                    <tr key={i} className="bench__skeleton" aria-hidden="true">
                      <td colSpan={columnCount}><span></span></td>
                    </tr>
                  ))
                : state.rows.map((m, i) => (
                    <tr key={m.id}>
                      <td className="bench__rank bench__pin bench__pin-rank">{first + i + 1}</td>
                      <td className="bench__pin bench__pin-model">
                        <a className="bench__model" href={m.url || "https://modelgrep.com"} target="_blank" rel="noopener noreferrer">
                          {displayName(m)}
                        </a>
                        <span className="bench__maker">{m.maker}</span>
                      </td>
                      {domain.columns.map((c) => (
                        <Cell key={c.key} model={m} domain={domain} column={c} range={range} />
                      ))}
                      {INFO_COLUMNS.map(([, label, , cell]) =>
                        cell ? (
                          <td key={label} data-col={label} className="bench__num">{cell(m)}</td>
                        ) : (
                          <td key={label} data-col={label} className="bench__caps-cell">
                            <span className="bench__caps">
                              {CAPABILITIES.filter(([k]) => m.capabilities?.[k]).map(([k, name]) => (
                                <span key={k} className="bench__cap">{name}</span>
                              ))}
                              {!CAPABILITIES.some(([k]) => m.capabilities?.[k]) && <span className="is-empty">—</span>}
                            </span>
                          </td>
                        )
                      )}
                    </tr>
                  ))}
            </tbody>
          </table>
        )}
      </div>

      {state.status !== "error" && state.rows.length > 0 && (
        <footer className="bench__foot">
          <a className="bench__credit" href="https://modelgrep.com" target="_blank" rel="noopener noreferrer">
            data via modelgrep.com
          </a>
          <span>
            Showing {first + 1}–{first + state.rows.length} of {state.total} models · prices in USD per million tokens
          </span>
          {totalPages > 1 && (
            <nav className="pager" aria-label="Pages">
              <button type="button" className="pager__step" onClick={() => goTo(page - 1)} disabled={page === 1} aria-label="Previous page">
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Previous
              </button>
              {pageItems(page, totalPages).map((n) =>
                typeof n === "number" ? (
                  <button
                    key={n}
                    type="button"
                    className={`pager__page${n === page ? " is-current" : ""}`}
                    onClick={() => goTo(n)}
                    aria-current={n === page ? "page" : undefined}
                    aria-label={`Page ${n}`}
                  >
                    {n}
                  </button>
                ) : (
                  <span key={n} className="pager__gap" aria-hidden="true">…</span>
                )
              )}
              <button type="button" className="pager__step" onClick={() => goTo(page + 1)} disabled={page === totalPages} aria-label="Next page">
                Next
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </nav>
          )}
        </footer>
      )}

      {running && <DomainRunDialog key={domain.key} domain={domain} onClose={() => setRunning(false)} />}
    </div>
  );
}
