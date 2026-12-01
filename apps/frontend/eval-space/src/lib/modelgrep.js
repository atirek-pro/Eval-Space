// modelgrep.com: a free, open, read-only model leaderboard (benchmark scores, price, speed, context), called
// straight from the browser (it allows any origin and needs no key). Its terms ask for a visible
// "data via modelgrep.com" link wherever the data is shown. Data refreshes hourly and the limit is 60 requests a
// minute per IP, so answers are cached in this tab for an hour.

const BASE = "https://modelgrep.com/api/v1";
const CACHE_MS = 60 * 60 * 1000;
const CACHE_KEY = "evalspace.modelgrep";
export const PAGE_SIZE = 50;

// Each domain: the API's sort key (`key`, checked against the live API to order by the domain's main score), a
// line on what it measures, and its columns. The first column is the score the domain ranks by; the rest are the
// other fields in the response about that domain. Only fields the API actually fills in are listed.
//   kind: "score" (0–100), "index" (open-ended), "elo" (arena rating), "pct" (percentile, 100 = best),
//         "winrate" (%), "count", "chips" (list of benchmark names), "category" (Design Arena category)
const builtFrom = (group) => ({
  key: `${group}_from`,
  label: "Built from",
  kind: "chips",
  path: [group, "components"],
  hint: "The benchmarks this score is made from",
});
const elo = (key, label, path, hint, votes) => ({ key, label, kind: "elo", path, hint, votes });

export const DOMAINS = [
  {
    key: "intelligence",
    label: "Overall",
    about: "General intelligence across reasoning, knowledge, maths and coding.",
    source: "Artificial Analysis",
    columns: [
      { key: "main", label: "Intelligence", kind: "index", path: ["artificial_analysis", "intelligence"], hint: "Artificial Analysis Intelligence Index" },
      { key: "intelligence_pct", label: "Percentile", kind: "pct", path: ["artificial_analysis", "intelligence_pct"], hint: "Rank among all models (100 = best)" },
      elo("lm_text", "Chat Elo", ["lmarena", "text"], "LMArena text arena rating, from human votes", ["lmarena", "votes", "text"]),
      elo("lm_vision", "Vision Elo", ["lmarena", "vision"], "LMArena vision arena rating, from human votes", ["lmarena", "votes", "vision"]),
      elo("lm_search", "Search Elo", ["lmarena", "search"], "LMArena search arena rating, from human votes", ["lmarena", "votes", "search"]),
      { key: "ugi", label: "UGI score", kind: "index", path: ["ugi", "score"], hint: "UGI Leaderboard: uncensored general intelligence" },
    ],
  },
  {
    key: "coding",
    label: "Coding",
    about: "Writing, fixing and reviewing real code.",
    columns: [
      { key: "main", label: "Coding score", kind: "score", path: ["coding", "score"], hint: "Coding score (0–100)" },
      builtFrom("coding"),
      { key: "aa_coding", label: "AA Coding index", kind: "index", path: ["artificial_analysis", "coding"], hint: "Artificial Analysis Coding Index" },
      { key: "aa_coding_pct", label: "Percentile", kind: "pct", path: ["artificial_analysis", "coding_pct"], hint: "Coding index rank among all models (100 = best)" },
      elo("da_fullstack", "Full-stack apps Elo", ["design_arena", "agents", "fullstack", "elo"], "Design Arena: building full-stack apps"),
      elo("da_website", "Website Elo", ["design_arena", "categories", "website", "elo"], "Design Arena: building websites"),
    ],
  },
  {
    key: "agentic",
    label: "Agents",
    about: "Carrying out multi-step tasks with tools, on their own.",
    columns: [
      { key: "main", label: "Agents score", kind: "score", path: ["agents", "score"], hint: "Agentic tasks score (0–100)" },
      builtFrom("agents"),
      elo("da_fullstack", "Full-stack agent Elo", ["design_arena", "agents", "fullstack", "elo"], "Design Arena: agents building full-stack apps"),
      elo("da_mobile", "Mobile apps agent Elo", ["design_arena", "agents", "mobileapps", "elo"], "Design Arena: agents building mobile apps"),
      { key: "bfcl", label: "Tool calling", kind: "score", path: ["bfcl", "overall"], hint: "Berkeley Function-Calling Leaderboard, overall" },
      elo("lm_search", "Search Elo", ["lmarena", "search"], "LMArena search arena rating", ["lmarena", "votes", "search"]),
    ],
  },
  {
    key: "math",
    label: "Math",
    about: "Competition maths and hard, research-level problems.",
    columns: [
      { key: "main", label: "Math score", kind: "score", path: ["math", "score"], hint: "Math score (0–100)" },
      builtFrom("math"),
    ],
  },
  {
    key: "science",
    label: "Science",
    about: "Graduate-level science questions.",
    columns: [
      { key: "main", label: "Science score", kind: "score", path: ["science", "score"], hint: "Science score (0–100)" },
      builtFrom("science"),
    ],
  },
  {
    key: "instruction_following",
    label: "Instruction following",
    about: "Following detailed instructions and constraints, rated by human votes.",
    columns: [
      { key: "main", label: "Instruction following Elo", kind: "elo", path: ["instruction_following", "score"], hint: "Instruction following rating (Elo)" },
      builtFrom("instruction_following"),
      elo("lm_text", "Chat Elo", ["lmarena", "text"], "LMArena text arena rating", ["lmarena", "votes", "text"]),
      { key: "lm_votes", label: "Chat votes", kind: "count", path: ["lmarena", "votes", "text"], hint: "Human votes behind the chat rating" },
    ],
  },
  {
    key: "design",
    label: "Design",
    about: "Building websites, UIs, games and 3D scenes, rated head-to-head by human votes.",
    source: "Design Arena",
    columns: [
      { key: "main", label: "Design Elo", kind: "elo", path: ["design_arena", "elo"], hint: "Design Arena rating, from head-to-head human votes" },
      { key: "da_win", label: "Win rate", kind: "winrate", path: ["design_arena", "win_rate"], hint: "Share of head-to-head matches won" },
      { key: "da_battles", label: "Battles", kind: "count", path: ["design_arena", "tournaments"], hint: "Head-to-head matches played" },
      { key: "da_best", label: "Best at", kind: "category", path: ["design_arena", "category"], hint: "The category it scores highest in" },
      elo("da_website", "Website", ["design_arena", "categories", "website", "elo"], "Design Arena: websites"),
      elo("da_ui", "UI components", ["design_arena", "categories", "uicomponent", "elo"], "Design Arena: UI components"),
      elo("da_game", "Game dev", ["design_arena", "categories", "gamedev", "elo"], "Design Arena: games"),
      elo("da_3d", "3D", ["design_arena", "categories", "3d", "elo"], "Design Arena: 3D scenes"),
      elo("da_dataviz", "Data viz", ["design_arena", "categories", "dataviz", "elo"], "Design Arena: data visualisation"),
      elo("da_svg", "SVG", ["design_arena", "categories", "svg", "elo"], "Design Arena: SVG graphics"),
      elo("da_fullstack", "Full-stack", ["design_arena", "agents", "fullstack", "elo"], "Design Arena: full-stack apps"),
      elo("da_mobile", "Mobile apps", ["design_arena", "agents", "mobileapps", "elo"], "Design Arena: mobile apps"),
    ],
  },
];

export const CATEGORY_NAMES = { website: "Website", uicomponent: "UI components", gamedev: "Game dev", "3d": "3D", dataviz: "Data viz", svg: "SVG" };

// How many top models a domain run uses.
export const RUN_TOP_N = 25;

// What capabilities mean, in table order; only the ones a model has are shown.
export const CAPABILITIES = [
  ["tools", "Tools"],
  ["reasoning", "Reasoning"],
  ["vision", "Vision"],
  ["structured", "Structured"],
  ["audio_in", "Audio in"],
  ["image_out", "Image out"],
];

export class ModelgrepError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readCache() {
  try {
    return JSON.parse(sessionStorage.getItem(CACHE_KEY)) || {};
  } catch {
    return {};
  }
}

function writeCache(cache) {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // storage full or unavailable: the cache is only a nicety
  }
}

// requests on their way, by URL: asking for the same page again meanwhile shares the one call
const inflight = new Map();

// GET /models with these params, from the hour-long cache when possible.
function getModels(params) {
  const url = `${BASE}/models?${new URLSearchParams(params)}`;
  const hit = readCache()[url];
  if (hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.body);
  if (!inflight.has(url)) {
    const call = fetchModels(url).finally(() => inflight.delete(url));
    inflight.set(url, call);
  }
  return inflight.get(url);
}

async function fetchModels(url) {
  let res;
  try {
    res = await fetch(url);
  } catch {
    throw new ModelgrepError(0, "Couldn't reach modelgrep.com. Check your connection and try again.");
  }
  if (res.status === 429) throw new ModelgrepError(429, "Too many requests to modelgrep.com. Wait a minute and try again.");
  if (!res.ok) throw new ModelgrepError(res.status, "modelgrep.com couldn't answer right now. Try again shortly.");
  const body = await res.json();

  // keep the cache small: drop expired entries and keep the newest 40
  const fresh = Object.entries(readCache()).filter(([, v]) => Date.now() - v.at < CACHE_MS);
  fresh.push([url, { at: Date.now(), body }]);
  writeCache(Object.fromEntries(fresh.slice(-40)));
  return body;
}

// One page of the leaderboard for a domain, optionally narrowed by a search.
export async function fetchLeaderboard({ domain, q = "", offset = 0, limit = PAGE_SIZE }) {
  const params = { benchmarked: "1", sort: domain, order: "desc", limit: String(limit), offset: String(offset) };
  if (q.trim()) params.q = q.trim();
  const body = await getModels(params);
  return { models: body.data ?? [], meta: body.meta ?? {} };
}

// The value at a column's path in a model's `benchmarks` (null when missing).
export function valueOf(model, column) {
  let cur = model?.benchmarks;
  for (const k of column.path) cur = cur?.[k];
  if (column.kind === "chips") return Array.isArray(cur) && cur.length ? cur : null;
  if (column.kind === "category") return typeof cur === "string" && cur ? cur : null;
  return typeof cur === "number" ? cur : null;
}

// A value as shown in the table: "—" when missing; 1 decimal for scores and indexes, whole numbers for Elo.
export function formatValue(v, column) {
  if (v == null) return "—";
  switch (column.kind) {
    case "elo":
      return String(Math.round(v));
    case "count":
      return Math.round(v).toLocaleString("en-US");
    case "pct": {
      const n = Math.round(v);
      const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th";
      return `${n}${suffix}`;
    }
    case "winrate":
      return `${+v.toFixed(1)}%`;
    case "category":
      return CATEGORY_NAMES[v] ?? v;
    case "chips":
      return v.join(", ");
    default:
      return (Math.round(v * 10) / 10).toString();
  }
}

// Tooltip for a cell: where the number comes from, e.g. "composite of otis-aime, frontiermath" or
// "LMArena · 5,842 votes".
export function cellSource(model, domain, column) {
  if (column.votes) {
    let v = model?.benchmarks;
    for (const k of column.votes) v = v?.[k];
    return typeof v === "number" ? `${column.hint} · ${v.toLocaleString("en-US")} votes` : column.hint;
  }
  if (column.key === "main" && !domain.source) {
    const d = model?.benchmarks?.[column.path[0]];
    if (d?.source) {
      const parts = Array.isArray(d.components) && d.components.length ? ` of ${d.components.join(", ")}` : "";
      return `${d.source}${parts}`;
    }
  }
  return column.hint;
}

// The benchmarks a domain's scores are built from across these models, most used first, e.g.
// ["cursorbench", "frontierswe", …]; or the domain's single source.
export function domainSources(domain, models) {
  if (domain.source) return [domain.source];
  const from = domain.columns.find((c) => c.kind === "chips");
  if (!from) return [];
  const counts = new Map();
  for (const m of models) for (const c of valueOf(m, from) ?? []) counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
}

// "Anthropic: Claude Fable 5.2" -> "Claude Fable 5.2"
export function displayName(model) {
  return (model?.name || model?.id || "").replace(/^[^:]{1,40}:\s*/, "");
}
