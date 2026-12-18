/**
 * The owner's feedback page for the lab, on localhost only. It shows a real position and the move
 * card two ways (the site's parameters and the tuner's champion, sides shuffled), or one card when
 * they agree, and records which is better plus tags ("wrong claim", "vague"…). The choices train
 * the reward model (train.ts `fitReward`) and the tags go into the failure queue.
 */
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DEFAULT_REASON_PARAMS, setReasonParams, type ReasonParams } from "../reason/params";
import { grade, type Grade } from "./critic";
import type { Sample } from "./dataset";
import { cachedSearcher } from "./engine";
import { explainSample } from "./generate";
import { Referee } from "./referee";
import { appendJsonl, hash, readJsonl } from "./store";
import type { Lab } from "./cli";

interface Shown {
  sample: Sample;
  a: { card: string[]; grade: Grade; params: string };
  b: { card: string[]; grade: Grade; params: string } | null;
}

let lock: Promise<unknown> = Promise.resolve();
const serial = <T>(f: () => Promise<T>): Promise<T> => {
  const p = lock.then(f, f);
  lock = p.catch(() => undefined);
  return p;
};

export async function serve(lab: Lab, dir: string, samples: Sample[], port = Number(process.env.LAB_PORT ?? 3377)) {
  const champFile = `${dir}/tune/champion.json`;
  const champion = (): ReasonParams | null => (existsSync(champFile) ? { ...DEFAULT_REASON_PARAMS, ...JSON.parse(readFileSync(champFile, "utf8")) } : null);
  const gen = cachedSearcher(lab.pool?.search ?? null, lab.gen, lab.genStats);
  const ref = new Referee(cachedSearcher(lab.pool?.search ?? null, lab.ref, lab.refStats));
  const feedbackFile = `${dir}/feedback.jsonl`;
  const done = () => new Set(readJsonl<{ sample: string }>(feedbackFile).map((f) => f.sample));
  const pending = new Map<string, Shown>();

  const render = (s: Sample, p: ReasonParams) =>
    serial(async () => {
      setReasonParams(p);
      try {
        const e = await explainSample(s, gen);
        const g = await grade(s, e, ref);
        return { card: e.card.map((l) => `${l.section ? `[${l.section}] ` : ""}${l.text}`), grade: g };
      } finally {
        setReasonParams(DEFAULT_REASON_PARAMS);
      }
    });

  const next = async (): Promise<Shown | null> => {
    const seen = done();
    const pool = samples.filter((s) => !seen.has(s.id));
    if (!pool.length) return null;
    const ch = champion();
    // Prefer moves where the champion's card differs from the site's: those are the decisions that matter.
    for (let tries = 0; tries < 12; tries++) {
      const s = pool[Math.floor(Math.random() * pool.length)];
      const a = await render(s, DEFAULT_REASON_PARAMS);
      const b = ch ? await render(s, ch) : null;
      const differs = !!b && b.card.join("\n") !== a.card.join("\n");
      if (differs || tries >= 6 || !ch) {
        const shown: Shown = { sample: s, a: { ...a, params: "site" }, b: differs ? { ...b!, params: hash(JSON.stringify(ch)) } : null };
        pending.set(s.id, shown);
        return shown;
      }
    }
    return null;
  };

  const server = createServer(async (req, res) => {
    try {
      if (req.url === "/" || req.url?.startsWith("/?")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(PAGE);
      } else if (req.url === "/api/next") {
        const s = await next();
        const flip = Math.random() < 0.5;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            s && {
              id: s.sample.id,
              fen: s.sample.cm.move.fenBefore,
              move: s.sample.cm.move.uci,
              best: s.sample.cm.bestUci,
              san: `${s.sample.cm.move.moveNumber}${s.sample.cm.move.color === "w" ? "." : "…"}${s.sample.cm.move.san}`,
              cls: s.sample.cm.cls,
              bestSan: s.sample.cm.bestSan,
              flip,
              left: flip && s.b ? s.b.card : s.a.card,
              right: s.b ? (flip ? s.a.card : s.b.card) : null,
              count: readJsonl(feedbackFile).length,
            },
          ),
        );
      } else if (req.url === "/api/feedback" && req.method === "POST") {
        let body = "";
        for await (const c of req) body += c;
        const f = JSON.parse(body) as { id: string; choice: string; flip: boolean; tags: string[]; note: string };
        const shown = pending.get(f.id);
        if (shown) {
          const pick = (g: Grade) => ({ dims: g.dims, falseClaims: g.falseClaims, score: g.score });
          // Map left/right back to a (site) and b (champion).
          const choice = !shown.b ? f.choice : f.choice === "left" ? (f.flip ? "b" : "a") : f.choice === "right" ? (f.flip ? "a" : "b") : f.choice;
          appendJsonl(feedbackFile, {
            ts: new Date().toISOString(),
            sample: f.id,
            kind: shown.b ? "pair" : "rating",
            choice,
            tags: f.tags,
            note: f.note,
            a: { ...pick(shown.a.grade), card: shown.a.card, params: shown.a.params },
            b: shown.b ? { ...pick(shown.b.grade), card: shown.b.card, params: shown.b.params } : null,
          });
          pending.delete(f.id);
        }
        res.writeHead(204);
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    } catch (e) {
      res.writeHead(500);
      res.end(String(e));
    }
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  console.log(`feedback page: http://localhost:${port}  (Ctrl+C to stop; choices go to ${feedbackFile})`);
  await new Promise(() => undefined);
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Explanation lab: feedback</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f2f4f1;color:#101613}
main{max-width:1180px;margin:0 auto;padding:20px;display:grid;grid-template-columns:360px 1fr;gap:24px}
.board{display:grid;grid-template-columns:repeat(8,44px);border:2px solid #101613;width:max-content}
.sq{width:44px;height:44px;display:flex;align-items:center;justify-content:center;font-size:34px;line-height:1}
.l{background:#eae6d6}.d{background:#5e8a6f}.from,.to{box-shadow:inset 0 0 0 4px #f5b300}.best{box-shadow:inset 0 0 0 4px #2e7dd7}
.cards{display:grid;grid-template-columns:1fr 1fr;gap:16px}.cards.one{grid-template-columns:1fr}
.card{background:#fff;border-radius:10px;padding:14px 16px;border:1px solid #d7ddd4}
.card p{margin:0 0 8px}.sec{font-weight:600;color:#55605a;font-size:13px}
.bar{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0}
button{font:inherit;padding:7px 12px;border-radius:8px;border:1px solid #101613;background:#fff;cursor:pointer}
button.main{background:#101613;color:#fff}.tag.on{background:#a36a00;color:#fff;border-color:#a36a00}
textarea{width:100%;font:inherit;min-height:48px}.meta{color:#55605a;font-size:13px}
</style></head><body><main><div><div id="board" class="board"></div><p id="info"></p><p class="meta">Yellow: the move played. Blue: the engine's move.<br>Keys: 1 left, 2 right, 3 same, 4 both bad, n skip.</p><p class="meta" id="count"></p></div>
<div><div id="cards" class="cards"></div>
<div class="bar" id="tags"></div><textarea id="note" placeholder="What's wrong or right (optional)"></textarea>
<div class="bar" id="choices"></div></div></main>
<script>
const P={p:"♟",n:"♞",b:"♝",r:"♜",q:"♛",k:"♚",P:"♙",N:"♘",B:"♗",R:"♖",Q:"♕",K:"♔"};
const TAGS=["wrong claim","vague","missed the point","too long","confusing","bad wording","great"];
let cur=null,tags=new Set();
function board(fen,mv,best){const rows=fen.split(" ")[0].split("/");const black=fen.split(" ")[1]==="b";let h="";
const sq=[];rows.forEach((r,ri)=>{let f=0;for(const c of r){if(/\\d/.test(c)){for(let i=0;i<+c;i++)sq.push([ri,f++,""])}else sq.push([ri,f++,c])}});
const order=black?sq.slice().reverse():sq;
for(const [ri,f,c] of order){const name="abcdefgh"[f]+(8-ri);const cls=((ri+f)%2?"d":"l")+(mv&&name===mv.slice(0,2)?" from":"")+(mv&&name===mv.slice(2,4)?" to":"")+(best&&best!==mv&&(name===best.slice(0,2)||name===best.slice(2,4))?" best":"");
h+='<div class="sq '+cls+'">'+(P[c]||"")+"</div>"}document.getElementById("board").innerHTML=h}
function card(lines){return '<div class="card">'+lines.map(l=>{const m=l.match(/^\\[(.+?)\\] (.*)$/);return m?'<p><span class="sec">'+m[1]+':</span> '+esc(m[2])+"</p>":"<p>"+esc(l)+"</p>"}).join("")+"</div>"}
function esc(s){return s.replace(/[&<>]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]))}
async function load(){const r=await fetch("/api/next");cur=await r.json();tags=new Set();document.getElementById("note").value="";
if(!cur){document.getElementById("cards").innerHTML="<p>Nothing left to rate. Thank you.</p>";return}
board(cur.fen,cur.move,cur.best);document.getElementById("info").textContent=cur.san+" · "+cur.cls+(cur.bestSan&&cur.best!==cur.move?" · best "+cur.bestSan:"");
document.getElementById("count").textContent=cur.count+" answers so far";
const c=document.getElementById("cards");c.className="cards"+(cur.right?"":" one");c.innerHTML=card(cur.left)+(cur.right?card(cur.right):"");
document.getElementById("tags").innerHTML=TAGS.map(t=>'<button class="tag" data-t="'+t+'">'+t+"</button>").join("");
document.querySelectorAll(".tag").forEach(b=>b.onclick=()=>{const t=b.dataset.t;tags.has(t)?tags.delete(t):tags.add(t);b.classList.toggle("on")});
const ch=cur.right?[["left","Left is better"],["right","Right is better"],["tie","Same"],["both-bad","Both bad"],["skip","Skip"]]:[["good","Good explanation"],["bad","Bad explanation"],["skip","Skip"]];
document.getElementById("choices").innerHTML=ch.map(([k,l],i)=>'<button class="'+(i<2?"main":"")+'" data-c="'+k+'">'+l+"</button>").join("");
document.querySelectorAll("[data-c]").forEach(b=>b.onclick=()=>send(b.dataset.c))}
async function send(choice){if(!cur)return;if(choice!=="skip")await fetch("/api/feedback",{method:"POST",body:JSON.stringify({id:cur.id,choice,flip:cur.flip,tags:[...tags],note:document.getElementById("note").value})});load()}
document.addEventListener("keydown",e=>{if(e.target.tagName==="TEXTAREA")return;const m=cur&&cur.right?{1:"left",2:"right",3:"tie",4:"both-bad",n:"skip"}:{1:"good",2:"bad",n:"skip"};if(m[e.key])send(m[e.key])});
load();
</script></body></html>`;
