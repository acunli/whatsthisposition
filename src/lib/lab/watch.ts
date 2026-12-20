/**
 * A live dashboard for the lab loop, on localhost only: `npm run lab -- watch` → http://localhost:3378
 * (LAB_WATCH_PORT). It only reads the lab's files (loop.log, status.json, history.jsonl,
 * feedback.jsonl, samples.jsonl), starts no engines, and runs beside the loop. The page asks
 * /api/state every 5 seconds.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";

export interface LogLine {
  /** ISO time, or "" for a line without a timestamp (a stack trace). */
  at: string;
  text: string;
}

export interface Cycle {
  /** 1, 2, 3… across restarts of the loop (`cycle` starts again at 1 after one). */
  i: number;
  run: number;
  cycle: number;
  at: string;
  newGames: number;
  cards: number;
  feedback: number;
  siteReward?: number;
  siteFalse?: number;
  valAuc?: number;
  valHand?: number;
  testAuc?: number;
  testHand?: number;
  gens?: number;
  converged?: boolean;
  accepted: number;
  diffCards?: number;
  heldSite?: number;
  heldCand?: number;
}

export interface Gen {
  gen: number;
  at: string;
  trainDiff: number;
  trainT: number | null;
  valDiff?: number;
  valT?: number | null;
  accepted: boolean;
  changes?: string;
  valChampion: number;
  sigma: number;
  stale: number;
}

export interface TuneRun {
  cycle: number;
  at: string;
  trainN: number;
  valN: number;
  baseline?: number;
  baselineFalse?: number;
  gens: Gen[];
  done: boolean;
}

const num = (s: string | undefined) => (s === undefined || !Number.isFinite(Number(s)) ? null : Number(s));

/** Log lines carry only a UTC time: walk back from the file's mtime, a day back whenever the clock runs backwards. */
export function datedLines(text: string, mtime: Date): LogLine[] {
  const raw = text.split("\n").filter((l) => l.trim());
  const out: LogLine[] = [];
  let day = Date.UTC(mtime.getUTCFullYear(), mtime.getUTCMonth(), mtime.getUTCDate());
  let next = mtime.getUTCHours() * 3600 + mtime.getUTCMinutes() * 60 + mtime.getUTCSeconds() + 5;
  for (let i = raw.length - 1; i >= 0; i--) {
    const m = raw[i].match(/^(\d\d):(\d\d):(\d\d) (.*)$/);
    if (!m) {
      out.push({ at: "", text: raw[i] });
      continue;
    }
    const s = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    if (s > next) day -= 86_400_000;
    next = s;
    out.push({ at: new Date(day + s * 1000).toISOString(), text: m[4] });
  }
  return out.reverse();
}

/** What the loop is doing, from its last line. */
export function phaseOf(text: string): string {
  if (/^gen \d+/.test(text)) return "tuning";
  if (/^(tuning on|val baseline)/.test(text)) return "tuning";
  if (/^(converged|stopped) after/.test(text)) return "report";
  if (/^converged: nothing/.test(text)) return "idle";
  if (/^cycle \d+/.test(text)) return "scoring";
  if (/^(site on test|collecting idea labels)/.test(text)) return "labelling";
  if (/^idea examples/.test(text)) return "ranker";
  if (/^(ranker|saved|not saved|too few|reward model)/.test(text)) return "reward";
  return "reviewing";
}

export function parseLoop(lines: LogLine[]): { cycles: Cycle[]; tune: TuneRun | null } {
  const cycles: Cycle[] = [];
  let cur: Cycle | null = null;
  let tune: TuneRun | null = null;
  let run = 1;
  for (const l of lines) {
    const t = l.text;
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^cycle (\d+): (\d+) new games, (\d+) cards, (\d+) feedback/))) {
      const c = Number(m[1]);
      if (cur && c <= cur.cycle) run++;
      cur = { i: cycles.length + 1, run, cycle: c, at: l.at, newGames: Number(m[2]), cards: Number(m[3]), feedback: Number(m[4]), accepted: 0 };
      cycles.push(cur);
      continue;
    }
    if (!cur) continue;
    if ((m = t.match(/^site on test: reward ([\d.]+), false\/100 ([\d.]+)/))) {
      cur.siteReward = Number(m[1]);
      cur.siteFalse = Number(m[2]);
    } else if ((m = t.match(/^ranker: val AUC ([\d.]+) \(hand weights ([\d.]+)\), test AUC ([\d.]+) \(hand ([\d.]+)\)/))) {
      cur.valAuc = Number(m[1]);
      cur.valHand = Number(m[2]);
      cur.testAuc = Number(m[3]);
      cur.testHand = Number(m[4]);
    } else if ((m = t.match(/^tuning on (\d+) train cards, judged on (\d+) val cards/))) {
      tune = { cycle: cur.i, at: l.at, trainN: Number(m[1]), valN: Number(m[2]), gens: [], done: false };
    } else if (tune && (m = t.match(/^val baseline ([\d.]+) \(false (\d+)\)/))) {
      tune.baseline = Number(m[1]);
      tune.baselineFalse = Number(m[2]);
    } else if (
      tune &&
      (m = t.match(/^gen (\d+): train ([-+]?[\d.]+) \((?:t )?(\S+?)\)(?:, val ([-+]?[\d.]+) \(t (\S+?)\))? ?(?:ACCEPTED (.*?))? · val champion ([\d.]+) · σ ([\d.]+) · stale (\d+)/))
    ) {
      const g: Gen = {
        gen: Number(m[1]),
        at: l.at,
        trainDiff: Number(m[2]),
        trainT: num(m[3]),
        accepted: !!m[6],
        valChampion: Number(m[7]),
        sigma: Number(m[8]),
        stale: Number(m[9]),
      };
      if (m[4] !== undefined) {
        g.valDiff = Number(m[4]);
        g.valT = num(m[5]);
      }
      if (m[6]) g.changes = m[6];
      tune.gens.push(g);
      if (g.accepted) cur.accepted++;
    } else if ((m = t.match(/^(converged|stopped) after (\d+) generations/))) {
      cur.gens = Number(m[2]);
      cur.converged = m[1] === "converged";
      if (tune) tune.done = true;
    } else if ((m = t.match(/^diff report: .*\((\d+) cards differ; held-out reward ([\d.]+) → ([\d.]+)\)/))) {
      cur.diffCards = Number(m[1]);
      cur.heldSite = Number(m[2]);
      cur.heldCand = Number(m[3]);
    }
  }
  return { cycles, tune };
}

const readJson = <T>(f: string): T | null => {
  try {
    return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as T) : null;
  } catch {
    return null;
  }
};
const counted = new Map<string, { key: string; n: number }>();
/** Lines in a file, recounted only when it changes (samples.jsonl runs to tens of MB). */
function lineCount(f: string): number {
  if (!existsSync(f)) return 0;
  const st = statSync(f);
  const key = `${st.size}:${st.mtimeMs}`;
  const c = counted.get(f);
  if (c?.key === key) return c.n;
  const n = readFileSync(f, "utf8").split("\n").filter((l) => l.trim()).length;
  counted.set(f, { key, n });
  return n;
}

function loopRunning(): boolean {
  try {
    return execFileSync("ps", ["-axo", "command"], { encoding: "utf8" })
      .split("\n")
      .some((l) => /lab\.mjs loop/.test(l));
  } catch {
    return false;
  }
}

interface HistoryEntry {
  ts: string;
  label: string;
  split?: string;
  n?: number;
  score?: number;
  falsePer100?: number;
  dims?: Record<string, number>;
  issues?: Record<string, number>;
}

export function state(dir: string) {
  const logFile = `${dir}/loop.log`;
  const hasLog = existsSync(logFile);
  const mtime = hasLog ? statSync(logFile).mtime : new Date(0);
  const lines = hasLog ? datedLines(readFileSync(logFile, "utf8"), mtime) : [];
  const { cycles, tune } = parseLoop(lines);
  const last = [...lines].reverse().find((l) => l.at);
  const status = readJson<{ ts: string; cycle: number; cards: number; converged: boolean; site: number; candidate: number; changed: string[] }>(`${dir}/status.json`);
  const params = (status?.changed ?? [])
    .map((c) => c.match(/^(\w+) ([-\d.]+)→([-\d.]+)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ name: m[1], site: Number(m[2]), champion: Number(m[3]) }));
  const history = existsSync(`${dir}/history.jsonl`)
    ? readFileSync(`${dir}/history.jsonl`, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => {
          try {
            return JSON.parse(l) as HistoryEntry;
          } catch {
            return null;
          }
        })
        .filter((h): h is HistoryEntry => !!h)
    : [];
  const withIssues = [...history].reverse().find((h) => h.issues && Object.keys(h.issues).length);
  const site = [...history].reverse().find((h) => /^loop-\d+-site$/.test(h.label));
  return {
    now: new Date().toISOString(),
    running: loopRunning(),
    log: { exists: hasLog, mtime: mtime.toISOString(), tail: lines.slice(-14) },
    phase: last ? phaseOf(last.text) : "none",
    lastLine: last ?? null,
    cycles,
    tune,
    params,
    games: lineCount(`${dir}/samples.jsonl`),
    feedback: lineCount(`${dir}/feedback.jsonl`),
    feedbackNeeded: 25,
    issues: withIssues
      ? { label: withIssues.label, ts: withIssues.ts, n: withIssues.n ?? 0, codes: Object.entries(withIssues.issues!).sort((a, b) => b[1] - a[1]).slice(0, 12) }
      : null,
    dims: site?.dims ?? null,
  };
}

export async function watch(dir: string, port = Number(process.env.LAB_WATCH_PORT ?? 3378)) {
  const server = createServer((req, res) => {
    if (req.url === "/api/state") {
      try {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(state(dir)));
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: (e as Error).message }));
      }
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  console.log(`lab dashboard: http://localhost:${port}`);
  await new Promise(() => undefined);
}

const PAGE = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Explanation lab</title>
<style>
:root {
  color-scheme: light;
  --page: #f9f9f9; --surface: #ffffff; --ink: #191919; --ink-2: #666666;
  --grid: #e7e7e7; --axis: #c2c2c2; --ring: rgba(11,11,11,0.10);
  --s1: #257de0; --s2: #f47230; --pos: #257de0; --neg: #ec4647;
  --good: #0aac23; --warning: #fbb315; --critical: #dc3c3d; --up-good: #006c10; --down-bad: #dc3c3d;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --page: #0b0b0b; --surface: #191919; --ink: #efefef; --ink-2: #9c9c9c;
    --grid: #303030; --axis: #474747; --ring: rgba(255,255,255,0.10);
    --s1: #338ced; --s2: #e76624; --pos: #338ced; --neg: #eb6263;
    --up-good: #53c556; --down-bad: #eb6263;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1240px; margin: 0 auto; padding: 24px 20px 48px; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 20px; margin-bottom: 20px; }
h1 { font-size: 20px; font-weight: 600; margin: 0; }
.pill { display: inline-flex; align-items: center; gap: 8px; padding: 4px 12px 4px 8px; border-radius: 999px; background: var(--surface); box-shadow: 0 0 0 1px var(--ring); font-weight: 500; }
.pill svg { flex: none; }
.muted { color: var(--ink-2); }
.small { font-size: 12px; }
.grid { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); }
.tiles { display: grid; gap: 16px; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); margin-bottom: 16px; }
.tiles .hero { grid-column: span 2; }
@media (max-width: 420px) { .tiles .hero { grid-column: auto; } }
.card { background: var(--surface); border-radius: 12px; box-shadow: 0 0 0 1px var(--ring); padding: 16px; min-width: 0; }
.card h2 { font-size: 14px; font-weight: 600; margin: 0 0 2px; }
.card .sub { font-size: 12px; color: var(--ink-2); margin: 0 0 10px; }
.tile .label { font-size: 12px; color: var(--ink-2); }
.tile .value { font-size: 26px; font-weight: 600; margin-top: 2px; }
.tile .delta { font-size: 12px; margin-top: 2px; }
.hero .value { font-size: 52px; line-height: 1.05; }
.good-text { color: var(--up-good); } .bad-text { color: var(--down-bad); }
.chart { position: relative; }
.chart svg { display: block; overflow: visible; }
.chart svg:focus-visible { outline: 2px solid var(--s1); outline-offset: 4px; border-radius: 4px; }
.tip { position: absolute; pointer-events: none; background: var(--surface); box-shadow: 0 0 0 1px var(--ring), 0 4px 16px rgba(0,0,0,0.12); border-radius: 8px; padding: 8px 10px; font-size: 12px; min-width: 140px; z-index: 2; display: none; }
.tip .head { color: var(--ink-2); margin-bottom: 4px; }
.tip .row { display: flex; align-items: center; gap: 8px; white-space: nowrap; }
.tip .row b { font-weight: 600; }
.tip .key { width: 12px; height: 2px; border-radius: 1px; flex: none; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 12px; color: var(--ink-2); margin: 0 0 6px; }
.legend span { display: inline-flex; align-items: center; gap: 6px; }
.legend i { width: 14px; height: 2px; border-radius: 1px; display: inline-block; }
.legend i.box { width: 10px; height: 10px; border-radius: 2px; }
details { margin-top: 8px; font-size: 12px; }
summary { cursor: pointer; color: var(--ink-2); }
table { border-collapse: collapse; margin-top: 6px; width: 100%; font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: 3px 8px 3px 0; border-bottom: 1px solid var(--grid); }
th { color: var(--ink-2); font-weight: 500; }
td.n, th.n { text-align: right; }
.meter { height: 8px; border-radius: 4px; background: color-mix(in srgb, var(--s1) 18%, var(--surface)); margin-top: 8px; overflow: hidden; }
.meter > div { height: 100%; background: var(--s1); border-radius: 4px; }
code, .log { font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
.log { white-space: pre-wrap; word-break: break-word; margin: 0; max-height: 320px; overflow: auto; }
.log .t { color: var(--ink-2); }
.wide { grid-column: 1 / -1; }
.empty { color: var(--ink-2); font-size: 12px; padding: 24px 0; text-align: center; }
.stale { opacity: 0.55; transition: opacity 0.2s; }
</style>
</head>
<body>
<main>
  <header>
    <h1>Explanation lab</h1>
    <span class="pill" id="status"></span>
    <span class="muted small" id="updated"></span>
  </header>
  <section class="tiles" id="tiles"></section>
  <section class="grid" id="charts">
    <div class="card"><h2>Held-out reward after each cycle</h2><p class="sub">Val and test cards, the site's rules against the tuned candidate. Higher is better.</p><div class="chart" id="c-held"></div></div>
    <div class="card"><h2>False claims per 100 cards</h2><p class="sub">The site's rules on the test cards, as the dataset grows. Lower is better.</p><div class="chart" id="c-false"></div></div>
    <div class="card"><h2 id="tune-title">This tuning run</h2><p class="sub" id="tune-sub"></p><div class="chart" id="c-tune"></div></div>
    <div class="card"><h2>Idea ranker against the hand-set weights</h2><p class="sub">AUC on held-out games: how well each ranks the ideas the engine line bears out. 0.5 is chance.</p><div class="chart" id="c-auc"></div></div>
    <div class="card"><h2>What the tuner changed</h2><p class="sub">Each weight in the candidate against the site's value, as a ratio. Not live until adopted.</p><div class="chart" id="c-params"></div></div>
    <div class="card"><h2>Most common problems</h2><p class="sub" id="issues-sub"></p><div class="chart" id="c-issues"></div></div>
    <div class="card wide"><h2>Loop log</h2><p class="sub">Latest lines, local time.</p><pre class="log" id="log"></pre></div>
  </section>
</main>
<script>
"use strict";
const $ = (id) => document.getElementById(id);
const NS = "http://www.w3.org/2000/svg";
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
function el(tag, attrs, text) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
  if (text !== undefined) e.textContent = text;
  return e;
}
function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
const fmt = (v, d) => (v === null || v === undefined || !isFinite(v) ? "–" : Number(v).toFixed(d));
const int = (v) => Number(v).toLocaleString("en");
const time = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
const ago = (iso) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return Math.round(s) + " s ago";
  if (s < 5400) return Math.round(s / 60) + " min ago";
  return (s / 3600).toFixed(1) + " h ago";
};

function niceStep(range, n) {
  const raw = range / n, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
}
function domain(min, max, zero) {
  if (zero) min = Math.min(0, min);
  if (max - min < 1e-9) { min -= 0.5; max += 0.5; }
  const pad = zero ? 0 : (max - min) * 0.15;
  const step = niceStep(max - min + 2 * pad, 4);
  return { lo: zero ? min : Math.floor((min - pad) / step) * step, hi: Math.ceil((max + pad) / step) * step, step };
}
const decimals = (step) => Math.max(0, -Math.floor(Math.log10(step) + 1e-9));

function empty(host, text) { host.textContent = ""; host.appendChild(h("div", "empty", text)); }
function signature(host, data) {
  const sig = JSON.stringify(data) + "|" + host.clientWidth + "|" + matchMedia("(prefers-color-scheme: dark)").matches;
  if (host.dataset.sig === sig) return false;
  host.dataset.sig = sig;
  return true;
}
function legend(host, items, box) {
  const lg = h("div", "legend");
  for (const it of items) {
    const s = h("span");
    const k = h("i", box ? "box" : "");
    k.style.background = it.color;
    s.append(k, document.createTextNode(it.name));
    lg.appendChild(s);
  }
  host.appendChild(lg);
}
function table(host, head, rows) {
  const d = h("details"), sm = h("summary", "", "Data table"), t = h("table"), tr = h("tr");
  head.forEach((c, i) => { const th = h("th", i ? "n" : "", c); tr.appendChild(th); });
  t.appendChild(tr);
  for (const r of rows) {
    const row = h("tr");
    r.forEach((c, i) => row.appendChild(h("td", i ? "n" : "", String(c))));
    t.appendChild(row);
  }
  d.append(sm, t);
  host.appendChild(d);
}

/** Lines over an integer x. opt: { series: [{name, color, values: [{x, y}]}], xLabel(x), yDigits, ref: {y, name}, marks: [{x, y}], title } */
function lineChart(host, opt) {
  if (!signature(host, opt)) return;
  host.textContent = "";
  const pts = opt.series.flatMap((s) => s.values.filter((v) => v.y !== null && v.y !== undefined && isFinite(v.y)));
  if (!pts.length) return empty(host, opt.emptyText || "No data yet");
  if (opt.series.length > 1) legend(host, opt.series);
  const W = Math.max(280, host.clientWidth), H = 210;
  const m = { l: 44, r: 16, t: 10, b: 26 };
  const xs = [...new Set(pts.map((p) => p.x))].sort((a, b) => a - b);
  let x0 = xs[0], x1 = xs[xs.length - 1];
  if (x0 === x1) { x0 -= 1; x1 += 1; }
  const ys = pts.map((p) => p.y).concat(opt.ref ? [opt.ref.y] : []);
  const d = domain(Math.min(...ys), Math.max(...ys), opt.zero);
  const sx = (x) => m.l + ((x - x0) / (x1 - x0)) * (W - m.l - m.r);
  const sy = (y) => m.t + (1 - (y - d.lo) / (d.hi - d.lo)) * (H - m.t - m.b);
  const svg = el("svg", { width: W, height: H, viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": opt.title, tabindex: "0" });
  const dig = decimals(d.step);
  for (let y = d.lo; y <= d.hi + d.step / 2; y += d.step) {
    svg.appendChild(el("line", { x1: m.l, x2: W - m.r, y1: sy(y), y2: sy(y), stroke: y === d.lo ? css("--axis") : css("--grid"), "stroke-width": 1, "shape-rendering": "crispEdges" }));
    svg.appendChild(el("text", { x: m.l - 6, y: sy(y) + 4, "text-anchor": "end", "font-size": 11, fill: css("--ink-2"), "font-variant-numeric": "tabular-nums" }, y.toFixed(dig)));
  }
  const every = Math.max(1, Math.ceil(xs.length / Math.max(2, Math.floor((W - m.l - m.r) / 56))));
  const shown = xs.filter((x, k) => k % every === 0);
  if (shown[shown.length - 1] !== xs[xs.length - 1]) {
    if (shown.length > 1 && sx(xs[xs.length - 1]) - sx(shown[shown.length - 1]) < 40) shown.pop();
    shown.push(xs[xs.length - 1]);
  }
  for (const x of shown) svg.appendChild(el("text", { x: sx(x), y: H - 8, "text-anchor": "middle", "font-size": 11, fill: css("--ink-2") }, opt.xTick ? opt.xTick(x) : String(x)));
  if (opt.ref) {
    svg.appendChild(el("line", { x1: m.l, x2: W - m.r, y1: sy(opt.ref.y), y2: sy(opt.ref.y), stroke: css("--ink-2"), "stroke-width": 1.5, "stroke-dasharray": "6 4" }));
    svg.appendChild(el("text", { x: W - m.r, y: sy(opt.ref.y) - 5, "text-anchor": "end", "font-size": 11, fill: css("--ink-2") }, opt.ref.name + " " + fmt(opt.ref.y, 2)));
  }
  for (const s of opt.series) {
    const v = s.values.filter((p) => p.y !== null && p.y !== undefined && isFinite(p.y));
    if (!v.length) continue;
    const dd = v.map((p, k) => (k ? "L" : "M") + sx(p.x).toFixed(1) + " " + sy(p.y).toFixed(1)).join(" ");
    svg.appendChild(el("path", { d: dd, fill: "none", stroke: s.color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    const e = v[v.length - 1];
    svg.appendChild(el("circle", { cx: sx(e.x), cy: sy(e.y), r: 4, fill: s.color, stroke: css("--surface"), "stroke-width": 2 }));
  }
  for (const mk of opt.marks || []) svg.appendChild(el("circle", { cx: sx(mk.x), cy: sy(mk.y), r: 4, fill: opt.series[0].color, stroke: css("--surface"), "stroke-width": 2 }));
  const cross = el("line", { y1: m.t, y2: H - m.b, stroke: css("--axis"), "stroke-width": 1, visibility: "hidden" });
  svg.appendChild(cross);
  const dots = opt.series.map((s) => { const c = el("circle", { r: 4, fill: s.color, stroke: css("--surface"), "stroke-width": 2, visibility: "hidden" }); svg.appendChild(c); return c; });
  const hit = el("rect", { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: "transparent" });
  svg.appendChild(hit);
  host.appendChild(svg);
  const tip = h("div", "tip");
  host.appendChild(tip);
  let at = -1;
  const show = (k) => {
    at = Math.max(0, Math.min(xs.length - 1, k));
    const x = xs[at];
    cross.setAttribute("x1", sx(x)); cross.setAttribute("x2", sx(x)); cross.setAttribute("visibility", "visible");
    tip.textContent = "";
    tip.appendChild(h("div", "head", opt.xLabel ? opt.xLabel(x) : String(x)));
    opt.series.forEach((s, i) => {
      const p = s.values.find((q) => q.x === x);
      const ok = p && p.y !== null && p.y !== undefined && isFinite(p.y);
      dots[i].setAttribute("visibility", ok ? "visible" : "hidden");
      if (ok) { dots[i].setAttribute("cx", sx(x)); dots[i].setAttribute("cy", sy(p.y)); }
      const row = h("div", "row"), key = h("span", "key");
      key.style.background = s.color;
      row.append(key, h("b", "", ok ? fmt(p.y, opt.yDigits) : "–"), h("span", "muted", s.name));
      tip.appendChild(row);
    });
    if (opt.extra) for (const line of opt.extra(x)) tip.appendChild(h("div", "muted", line));
    tip.style.display = "block";
    const left = sx(x) + 12 + tip.offsetWidth > W ? sx(x) - 12 - tip.offsetWidth : sx(x) + 12;
    tip.style.left = left + "px";
    tip.style.top = (opt.series.length > 1 ? 24 : 0) + "px";
  };
  const hide = () => { at = -1; tip.style.display = "none"; cross.setAttribute("visibility", "hidden"); dots.forEach((c) => c.setAttribute("visibility", "hidden")); };
  hit.addEventListener("pointermove", (ev) => {
    const r = svg.getBoundingClientRect(), px = ev.clientX - r.left;
    let best = 0;
    xs.forEach((x, k) => { if (Math.abs(sx(x) - px) < Math.abs(sx(xs[best]) - px)) best = k; });
    show(best);
  });
  hit.addEventListener("pointerleave", hide);
  svg.addEventListener("focus", () => show(xs.length - 1));
  svg.addEventListener("blur", hide);
  svg.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowLeft") { show(at - 1); ev.preventDefault(); }
    if (ev.key === "ArrowRight") { show(at + 1); ev.preventDefault(); }
  });
  if (opt.table) table(host, opt.table.head, opt.table.rows);
}

/** A bar with a 4px rounded data end and a square baseline end. */
function bar(x0, x1, y, t) {
  const r = Math.min(4, Math.abs(x1 - x0), t / 2);
  if (x1 >= x0) return "M" + x0 + " " + y + "H" + (x1 - r) + "Q" + x1 + " " + y + " " + x1 + " " + (y + r) + "V" + (y + t - r) + "Q" + x1 + " " + (y + t) + " " + (x1 - r) + " " + (y + t) + "H" + x0 + "Z";
  return "M" + x0 + " " + y + "H" + (x1 + r) + "Q" + x1 + " " + y + " " + x1 + " " + (y + r) + "V" + (y + t - r) + "Q" + x1 + " " + (y + t) + " " + (x1 + r) + " " + (y + t) + "H" + x0 + "Z";
}

/** Horizontal bars. rows: [{label, value, text, tip}]; diverging: bars grow left or right from the middle. */
function barChart(host, rows, opt) {
  if (!signature(host, { rows, opt })) return;
  host.textContent = "";
  if (!rows.length) return empty(host, opt.emptyText);
  if (opt.legend) legend(host, opt.legend, true);
  const W = Math.max(280, host.clientWidth), rowH = 24, t = 12, labelW = Math.min(170, W * 0.36), valueW = 92;
  const H = rows.length * rowH + 4;
  const svg = el("svg", { width: W, height: H, viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": opt.title });
  const a = labelW + 8, b = W - valueW;
  const max = Math.max(...rows.map((r) => Math.abs(r.value)), 1e-9);
  const mid = opt.diverging ? (a + b) / 2 : a;
  const scale = (v) => (opt.diverging ? ((b - a) / 2) * (v / max) : (b - a) * (v / max));
  svg.appendChild(el("line", { x1: mid, x2: mid, y1: 0, y2: H, stroke: css("--axis"), "stroke-width": 1, "shape-rendering": "crispEdges" }));
  const tip = h("div", "tip");
  rows.forEach((r, k) => {
    const y = k * rowH + (rowH - t) / 2;
    const g = el("g", { tabindex: "0", role: "img", "aria-label": r.label + ": " + r.text });
    g.appendChild(el("text", { x: labelW, y: y + t - 1, "text-anchor": "end", "font-size": 12, fill: css("--ink") }, r.label));
    const x1 = mid + scale(r.value);
    const color = opt.diverging ? (r.value >= 0 ? css("--pos") : css("--neg")) : css("--s1");
    const shape = el("path", { d: bar(mid, x1, y, t), fill: color });
    g.appendChild(shape);
    const tx = opt.diverging ? b + 4 : Math.max(x1, mid) + 6;
    g.appendChild(el("text", { x: tx, y: y + t - 1, "font-size": 12, fill: css("--ink-2"), "font-variant-numeric": "tabular-nums" }, r.text));
    g.appendChild(el("rect", { x: 0, y: k * rowH, width: W, height: rowH, fill: "transparent" }));
    const on = () => {
      shape.setAttribute("opacity", "0.8");
      tip.textContent = "";
      tip.appendChild(h("div", "head", r.label));
      tip.appendChild(h("div", "row")).appendChild(h("b", "", r.tip || r.text));
      tip.style.display = "block";
      tip.style.left = Math.min(W - tip.offsetWidth, labelW + 12) + "px";
      tip.style.top = (k * rowH + rowH + (opt.legend ? 24 : 0)) + "px";
    };
    const off = () => { shape.removeAttribute("opacity"); tip.style.display = "none"; };
    g.addEventListener("pointerenter", on); g.addEventListener("pointerleave", off);
    g.addEventListener("focus", on); g.addEventListener("blur", off);
    svg.appendChild(g);
  });
  host.appendChild(svg);
  host.appendChild(tip);
  if (opt.table) table(host, opt.table.head, opt.table.rows);
}

function sparkline(values) {
  const v = values.filter((x) => x !== null && x !== undefined && isFinite(x)).slice(-12);
  const W = 120, H = 28, svg = el("svg", { width: W, height: H, viewBox: "0 0 " + W + " " + H, "aria-hidden": "true" });
  if (v.length < 2) return svg;
  const lo = Math.min(...v), hi = Math.max(...v), span = hi - lo || 1;
  const sx = (k) => 2 + (k / (v.length - 1)) * (W - 8), sy = (y) => 4 + (1 - (y - lo) / span) * (H - 8);
  svg.appendChild(el("path", { d: v.map((y, k) => (k ? "L" : "M") + sx(k).toFixed(1) + " " + sy(y).toFixed(1)).join(" "), fill: "none", stroke: css("--ink-2"), "stroke-width": 1.5, "stroke-linejoin": "round", "stroke-linecap": "round", opacity: 0.6 }));
  svg.appendChild(el("circle", { cx: sx(v.length - 1), cy: sy(v[v.length - 1]), r: 3, fill: css("--s1") }));
  return svg;
}
function tile(label, value, delta, extra, hero) {
  const c = h("div", "card tile" + (hero ? " hero" : ""));
  c.appendChild(h("div", "label", label));
  c.appendChild(h("div", "value", value));
  if (delta) { const d = h("div", "delta " + (delta.cls || "muted"), delta.text); c.appendChild(d); }
  if (extra) c.appendChild(extra);
  return c;
}
const ICON = {
  good: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="var(--good)"/><path d="M4.8 8.2l2.1 2.1 4.3-4.4" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  warning: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l7 12.5H1z" fill="var(--warning)"/><path d="M8 6v4" stroke="#0b0b0b" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="12" r="0.9" fill="#0b0b0b"/></svg>',
  critical: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="var(--critical)"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>',
};
const PHASE = {
  reviewing: "reviewing new games",
  scoring: "scoring the site's rules on the test cards",
  labelling: "labelling ideas for the ranker",
  ranker: "training the idea ranker",
  reward: "fitting the reward model",
  tuning: "tuning",
  report: "writing the candidate report",
  idle: "converged, waiting for new games or your A/B answers",
  none: "no log yet",
};
function setStatus(kind, text) {
  const p = $("status");
  p.innerHTML = ICON[kind];
  p.appendChild(document.createTextNode(text));
}

function render(s) {
  document.body.classList.remove("stale");
  const ageMin = (Date.now() - new Date(s.log.mtime).getTime()) / 60000;
  const tune = s.tune;
  const g = tune && tune.gens.length ? tune.gens[tune.gens.length - 1] : null;
  let phase = PHASE[s.phase] || s.phase;
  if (s.phase === "tuning" && g) phase = "tuning, generation " + g.gen + (g.stale ? " (no gain for " + g.stale + " of 12)" : "");
  if (!s.log.exists) setStatus("warning", "No loop log yet: start it with npm run lab -- loop");
  else if (!s.running) setStatus("critical", "Stopped · last line " + ago(s.log.mtime));
  else if (ageMin > 20 && s.phase !== "idle") setStatus("warning", "Running, but no new line for " + Math.round(ageMin) + " min · " + phase);
  else setStatus("good", "Running · " + phase);

  const cy = s.cycles, last = cy[cy.length - 1] || {};
  const latestOf = (k) => { for (let i = cy.length - 1; i >= 0; i--) if (cy[i][k] !== undefined) return cy[i]; return {}; };
  const lr = latestOf("siteReward"), la = latestOf("testAuc");
  const withHeld = cy.filter((c) => c.heldCand !== undefined), lh = withHeld[withHeld.length - 1];
  const tiles = $("tiles");
  tiles.textContent = "";
  const gain = lh ? lh.heldCand - lh.heldSite : null;
  tiles.appendChild(tile("Tuned candidate, held-out reward", lh ? fmt(lh.heldCand, 2) : "–", lh ? { text: (gain >= 0 ? "+" : "") + fmt(gain, 2) + " against the site's " + fmt(lh.heldSite, 2) + " on the same cards", cls: gain > 0 ? "good-text" : gain < 0 ? "bad-text" : "muted" } : null, null, true));
  const sr = cy.map((c) => c.siteReward);
  tiles.appendChild(tile("Site's rules, test reward", fmt(lr.siteReward, 2), { text: "cycle " + (lr.cycle ?? "–") }, sparkline(sr)));
  const sf = cy.map((c) => c.siteFalse), first = cy.find((c) => c.siteFalse !== undefined);
  const fd = first && lr.siteFalse !== undefined ? lr.siteFalse - first.siteFalse : null;
  tiles.appendChild(tile("False claims per 100 cards", fmt(lr.siteFalse, 1), fd !== null ? { text: (fd > 0 ? "+" : "") + fmt(fd, 1) + " since cycle " + first.cycle, cls: fd < 0 ? "good-text" : fd > 0 ? "bad-text" : "muted" } : null, sparkline(sf)));
  tiles.appendChild(tile("Cards in the dataset", last.cards !== undefined ? int(last.cards) : "–", { text: int(s.games) + " games" }, sparkline(cy.map((c) => c.cards))));
  tiles.appendChild(tile("Idea ranker AUC, test", fmt(la.testAuc, 3), la.testHand !== undefined ? { text: "hand-set weights " + fmt(la.testHand, 3) } : null, sparkline(cy.map((c) => c.testAuc))));
  const fb = tile("Your A/B answers", s.feedback + " of " + s.feedbackNeeded, { text: s.feedback >= s.feedbackNeeded ? "enough to fit the reward model" : "npm run lab -- serve" });
  const meter = h("div", "meter"), fill = h("div");
  fill.style.width = Math.min(100, (100 * s.feedback) / s.feedbackNeeded) + "%";
  meter.appendChild(fill);
  fb.appendChild(meter);
  tiles.appendChild(fb);

  const label = (x) => { const c = cy.find((q) => q.i === x); return c ? "Cycle " + c.cycle + (c.run > 1 ? " (run " + c.run + ")" : "") + " · " + time(c.at) : ""; };
  const tick = (x) => { const c = cy.find((q) => q.i === x); return c ? String(c.cycle) : ""; };
  lineChart($("c-held"), {
    title: "Held-out reward, site against candidate",
    series: [
      { name: "Site's rules", color: css("--s1"), values: withHeld.map((c) => ({ x: c.i, y: c.heldSite })) },
      { name: "Tuned candidate", color: css("--s2"), values: withHeld.map((c) => ({ x: c.i, y: c.heldCand })) },
    ],
    xLabel: label, xTick: tick, yDigits: 2,
    extra: (x) => { const c = cy.find((q) => q.i === x); return c && c.diffCards !== undefined ? [c.diffCards + " cards read differently"] : []; },
    table: { head: ["Cycle", "Site", "Candidate", "Cards differ"], rows: withHeld.map((c) => [c.cycle, fmt(c.heldSite, 2), fmt(c.heldCand, 2), c.diffCards]) },
  });
  lineChart($("c-false"), {
    title: "False claims per 100 cards",
    series: [{ name: "Site's rules, test cards", color: css("--s1"), values: cy.map((c) => ({ x: c.i, y: c.siteFalse })) }],
    xLabel: label, xTick: tick, yDigits: 1, zero: true,
    extra: (x) => { const c = cy.find((q) => q.i === x); return c ? [int(c.cards) + " cards · reward " + fmt(c.siteReward, 2)] : []; },
    table: { head: ["Cycle", "False / 100", "Reward", "Cards"], rows: cy.map((c) => [c.cycle, fmt(c.siteFalse, 1), fmt(c.siteReward, 2), c.cards]) },
  });
  if (tune) {
    const tc = cy.find((q) => q.i === tune.cycle);
    $("tune-title").textContent = "This tuning run" + (tc ? " · cycle " + tc.cycle : "") + (tune.done ? " (finished)" : "");
    $("tune-sub").textContent = "Best validation reward so far, per generation. Dots mark accepted changes. " + int(tune.trainN) + " train cards, " + int(tune.valN) + " val cards.";
    lineChart($("c-tune"), {
      title: "Tuning run",
      series: [{ name: "Val champion", color: css("--s1"), values: tune.gens.map((q) => ({ x: q.gen, y: q.valChampion })) }],
      ref: tune.baseline !== undefined ? { y: tune.baseline, name: "Start" } : null,
      marks: tune.gens.filter((q) => q.accepted).map((q) => ({ x: q.gen, y: q.valChampion })),
      xLabel: (x) => "Generation " + x, yDigits: 2, emptyText: "Starting…",
      extra: (x) => {
        const q = tune.gens.find((z) => z.gen === x);
        if (!q) return [];
        const out = ["best try on train " + (q.trainDiff >= 0 ? "+" : "") + fmt(q.trainDiff, 2) + " (t " + fmt(q.trainT, 1) + ")"];
        if (q.valDiff !== undefined) out.push("on val " + (q.valDiff >= 0 ? "+" : "") + fmt(q.valDiff, 2) + " (t " + fmt(q.valT, 1) + ")");
        if (q.accepted) out.push("accepted: " + q.changes);
        out.push("step size σ " + fmt(q.sigma, 2) + " · no gain for " + q.stale);
        return out;
      },
      table: { head: ["Gen", "Val champion", "Train gain", "t", "Accepted"], rows: tune.gens.map((q) => [q.gen, fmt(q.valChampion, 2), fmt(q.trainDiff, 2), fmt(q.trainT, 1), q.accepted ? "yes" : ""]) },
    });
  } else empty($("c-tune"), "No tuning run in the log yet");
  const withAuc = cy.filter((c) => c.testAuc !== undefined);
  lineChart($("c-auc"), {
    title: "Idea ranker AUC",
    series: [
      { name: "Learned ranker", color: css("--s1"), values: withAuc.map((c) => ({ x: c.i, y: c.testAuc })) },
      { name: "Hand-set weights", color: css("--s2"), values: withAuc.map((c) => ({ x: c.i, y: c.testHand })) },
    ],
    xLabel: label, xTick: tick, yDigits: 3,
    table: { head: ["Cycle", "Learned", "Hand-set", "Val learned", "Val hand"], rows: withAuc.map((c) => [c.cycle, fmt(c.testAuc, 3), fmt(c.testHand, 3), fmt(c.valAuc, 3), fmt(c.valHand, 3)]) },
  });
  const ps = s.params
    .filter((p) => p.site)
    .map((p) => ({ ...p, r: Math.log2(Math.abs(p.champion / p.site) || 1) * Math.sign(p.champion / p.site || 1) }))
    .sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
  barChart($("c-params"), ps.slice(0, 14).map((p) => ({ label: p.name, value: p.r, text: p.site + " → " + p.champion, tip: "×" + fmt(p.champion / p.site, 2) + " (" + p.site + " → " + p.champion + ")" })), {
    title: "Parameter changes", diverging: true, emptyText: "The candidate still matches the site",
    legend: [{ name: "Raised", color: css("--pos") }, { name: "Lowered", color: css("--neg") }],
    table: { head: ["Weight", "Site", "Candidate", "Ratio"], rows: ps.map((p) => [p.name, p.site, p.champion, "×" + fmt(p.champion / p.site, 2)]) },
  });
  if (s.issues) {
    $("issues-sub").textContent = "Issue codes from the critic, " + s.issues.label + " (" + int(s.issues.n) + " cards, " + time(s.issues.ts) + "). Fewer is better.";
    barChart($("c-issues"), s.issues.codes.map(([k, n]) => ({ label: k, value: n, text: int(n) })), {
      title: "Most common problems", emptyText: "No issues",
      table: { head: ["Issue", "Cards"], rows: s.issues.codes },
    });
  } else {
    $("issues-sub").textContent = "";
    empty($("c-issues"), "Appears after the next cycle's test scoring");
  }
  const log = $("log");
  log.textContent = "";
  for (const l of s.log.tail) {
    if (l.at) log.appendChild(h("span", "t", time(l.at) + "  "));
    log.appendChild(document.createTextNode(l.text + "\\n"));
  }
  log.scrollTop = log.scrollHeight;
  lastOk = Date.now();
}

let lastOk = 0, latest = null;
async function poll() {
  try {
    const r = await fetch("/api/state", { cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    latest = await r.json();
    render(latest);
  } catch (e) {
    document.body.classList.add("stale");
    setStatus("critical", "Dashboard can't read the lab: is npm run lab -- watch still running?");
  }
}
setInterval(() => { if (lastOk) $("updated").textContent = "updated " + ago(new Date(lastOk).toISOString()); }, 1000);
setInterval(poll, 5000);
let rs;
addEventListener("resize", () => { clearTimeout(rs); rs = setTimeout(() => latest && render(latest), 150); });
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => latest && render(latest));
poll();
</script>
</body>
</html>`;
