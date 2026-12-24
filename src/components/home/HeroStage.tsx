"use client";

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { PreviewGame } from "@/lib/content/preview";
import { replay, type PieceKind, type Replay } from "@/lib/content/replay";
import { CLASS_INFO } from "@/lib/review/classify";

/**
 * The home page's stage: a marble chess set in the dark. At the top of the page one white
 * knight floats above its square, huge in a close-up beside the hero's text. Scrolling sets it
 * down and pulls the camera up and back to the whole board, where a reviewed game (heroGame)
 * replays one move of every label, going straight from one to the next, each stamped with its
 * label over the piece (the `badge` element) while the page shows the review's sentence (`onMoment`).
 *
 * The set is the "Chess Set" model by Riley Queen on Poly Haven (CC0), baked into
 * public/models/set/ by scripts/bake-set.py: about 160 KB of geometry and 330 KB of textures.
 */

const MODEL = "/models/set";
/** The meshes in set.bin.gz, in order (the board is the last). */
const KINDS: PieceKind[] = ["p", "n", "b", "r", "q", "k"];
/** The stage's colour: keep in step with --stage in globals.css. */
const STAGE = 0x070a09;
/** The light theme's room: the page's colour (--night). */
const STAGE_LIGHT = 0xf1f1ed;
/** How high the hero's knight floats above its square, in squares. */
const FLOAT = 1.7;

const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const inOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
/** A square's centre: a1 at (-3.5, 3.5), h8 at (3.5, -3.5); White sits at +z. */
const sqX = (s: number) => (s % 8) - 3.5;
const sqZ = (s: number) => 3.5 - (s >> 3);

// ── The model ──

/** Unpacks set.bin.gz (see scripts/bake-set.py for the layout). */
function decode(buf: ArrayBuffer): THREE.BufferGeometry[] {
  const dv = new DataView(buf);
  const bytes = new Uint8Array(buf);
  if (dv.getUint32(0, true) !== 0x53505457) throw new Error("set.bin: not a chess set"); // "WTPS"
  const count = dv.getUint32(8, true);
  let off = 12;
  const u16 = (n: number) => {
    const out = new Uint16Array(n);
    let prev = 0;
    for (let i = 0; i < n; i++) {
      const z = (bytes[off + i] << 8) | bytes[off + n + i];
      prev = (prev + ((z >>> 1) ^ -(z & 1))) & 0xffff;
      out[i] = prev;
    }
    off += 2 * n;
    return out;
  };
  const meshes: THREE.BufferGeometry[] = [];
  for (let k = 0; k < count; k++) {
    const n = dv.getUint32(off, true);
    const m = dv.getUint32(off + 4, true);
    const lo = [0, 1, 2].map((i) => dv.getFloat32(off + 8 + i * 4, true));
    const size = [0, 1, 2].map((i) => dv.getFloat32(off + 20 + i * 4, true));
    off += 32;
    const p = [u16(n), u16(n), u16(n)];
    const uv = [u16(n), u16(n)];
    const ox = bytes.subarray(off, off + n);
    const oy = bytes.subarray(off + n, off + 2 * n);
    off += 2 * n;
    const index = u16(m);
    off += (4 - (off % 4)) % 4;

    const pos = new Float32Array(n * 3);
    const nor = new Float32Array(n * 3);
    const tex = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < 3; c++) pos[i * 3 + c] = lo[c] + (p[c][i] / 65535) * size[c];
      tex[i * 2] = uv[0][i] / 65535;
      tex[i * 2 + 1] = uv[1][i] / 65535;
      // Octahedral normals.
      let x = (ox[i] / 255) * 2 - 1;
      let y = (oy[i] / 255) * 2 - 1;
      const z = 1 - Math.abs(x) - Math.abs(y);
      if (z < 0) [x, y] = [(1 - Math.abs(y)) * (x >= 0 ? 1 : -1), (1 - Math.abs(x)) * (y >= 0 ? 1 : -1)];
      const l = Math.hypot(x, y, z) || 1;
      nor[i * 3] = x / l;
      nor[i * 3 + 1] = y / l;
      nor[i * 3 + 2] = z / l;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
    g.setAttribute("uv", new THREE.BufferAttribute(tex, 2));
    g.setIndex(new THREE.BufferAttribute(index, 1));
    g.computeBoundingBox();
    meshes.push(g);
  }
  return meshes;
}

async function loadSet(): Promise<THREE.BufferGeometry[]> {
  const raw = new Uint8Array(await (await fetch(`${MODEL}/set.bin.gz`)).arrayBuffer());
  // Served as a .gz file, but a server may also have unpacked it on the way.
  const gz = raw[0] === 0x1f && raw[1] === 0x8b;
  const buf = gz ? await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer() : raw.buffer;
  return decode(buf);
}

async function loadMaterial(name: "white" | "black" | "board", anisotropy: number) {
  const loader = new THREE.TextureLoader();
  const tex = (kind: string, srgb = false) =>
    loader.loadAsync(`${MODEL}/${name}-${kind}.webp`).then((t) => {
      t.flipY = false; // laid out for glTF
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = anisotropy;
      return t;
    });
  const [map, normalMap, arm] = await Promise.all([tex("color", true), tex("normal"), tex("arm")]);
  return new THREE.MeshStandardMaterial({ map, normalMap, aoMap: arm, roughnessMap: arm, metalnessMap: arm, roughness: name === "board" ? 0.9 : 1, metalness: 1 });
}

// ── The replay's timing ──

interface Beat {
  /** From the position after `from` moves to the one after `to`: one move, or a time-lapse jump. */
  from: number;
  to: number;
  t0: number;
  anim: number;
  hold: number;
  /** A key moment's move: slow, then held while its label and sentence show. */
  key: boolean;
}

interface Schedule {
  beats: Beat[];
  total: number;
}

/**
 * Straight to each key moment: the pieces glide to the position before it in one go, then its
 * move is played slowly and held while its label and sentence show, the longer the sentence the
 * longer the hold. After the last the pieces rewind to the start and it loops.
 */
function schedule(r: Replay, keys: number[], words: number[]): Schedule {
  const beats: Beat[] = [];
  let t = 0.4;
  let ply = 0;
  const add = (to: number, anim: number, hold: number, key = false) => {
    beats.push({ from: ply, to, t0: t, anim, hold, key });
    t += anim + hold;
    ply = to;
  };
  keys.forEach((k, i) => {
    if (k <= ply || k > r.moves.length) return;
    if (k - 1 > ply) add(k - 1, k - 1 === ply + 1 ? 0.45 : 0.9, 0.35);
    add(k, 1.0, clamp(1.6 + words[i] * 0.24, 3.2, 6), true);
  });
  t += 1;
  add(0, 1.3, 0.6);
  return { beats, total: t };
}

// ── The component ──

interface Props {
  game: PreviewGame;
  /** How far the page has scrolled from the hero shot (0) to the whole board (1). */
  progress: { current: number };
  /** Whether the stage is on screen: it draws only then. */
  active: boolean;
  /** The key moment on the board (its index in game.moments), or null between them. */
  onMoment: (i: number | null) => void;
  /** Placed over the piece of the key moment shown. */
  badge: { current: HTMLDivElement | null };
  /** A key moment to show and hold (its index in game.moments), while the visitor points at its label; null to play on. */
  pin: { current: number | null };
  /** The light theme: a bright room instead of the dark one. */
  light: boolean;
  onReady: () => void;
}

export default function HeroStage({ game, progress, active, onMoment, badge, pin, light, onReady }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const run = useRef({ active, start: () => {} });
  const cb = useRef({ onMoment, onReady });
  useEffect(() => {
    cb.current = { onMoment, onReady };
  });
  useEffect(() => {
    run.current.active = active;
    if (active) run.current.start();
  }, [active]);
  const look = useRef(light);
  useEffect(() => {
    look.current = light;
  }, [light]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const runner = run.current;
    let disposed = false;
    let raf = 0;
    const small = Math.min(window.innerWidth, window.innerHeight) < 700;

    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, small ? 1.5 : 1.75));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(STAGE);
    scene.fog = new THREE.Fog(STAGE, 4, 12);
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.24;
    pmrem.dispose();

    const camera = new THREE.PerspectiveCamera(24, 1, 0.1, 80);

    // Light: a warm spot from above, an orange rim from behind, a faint cool fill.
    const spot = new THREE.SpotLight(0xfff1de, 3.2, 0, 0.34, 0.85, 0);
    spot.castShadow = true;
    spot.shadow.mapSize.set(small ? 1024 : 2048, small ? 1024 : 2048);
    spot.shadow.bias = -0.0003;
    spot.shadow.normalBias = 0.02;
    spot.shadow.camera.near = 2;
    spot.shadow.camera.far = 40;
    scene.add(spot, spot.target);
    const rim = new THREE.DirectionalLight(0xff7a33, 1.7);
    scene.add(rim, rim.target);
    const fill = new THREE.HemisphereLight(0x9db3c8, 0x120c08, 0.22);
    scene.add(fill);

    // Dust in the light, drifting up slowly: the room's air.
    const DUST = small ? 160 : 320;
    const dustPos = new Float32Array(DUST * 3);
    const dustSpeed = new Float32Array(DUST);
    for (let i = 0; i < DUST; i++) {
      dustPos[i * 3] = (Math.random() - 0.5) * 9;
      dustPos[i * 3 + 1] = Math.random() * 5 - 1.5;
      dustPos[i * 3 + 2] = (Math.random() - 0.5) * 9;
      dustSpeed[i] = 0.03 + Math.random() * 0.07;
    }
    const dustGeo = new THREE.BufferGeometry();
    dustGeo.setAttribute("position", new THREE.BufferAttribute(dustPos, 3));
    const mote = document.createElement("canvas");
    mote.width = mote.height = 32;
    const mg = mote.getContext("2d")!;
    const grad = mg.createRadialGradient(16, 16, 0, 16, 16, 16);
    grad.addColorStop(0, "rgba(255,255,255,1)");
    grad.addColorStop(0.35, "rgba(255,255,255,0.5)");
    grad.addColorStop(1, "rgba(255,255,255,0)");
    mg.fillStyle = grad;
    mg.fillRect(0, 0, 32, 32);
    const moteTex = new THREE.CanvasTexture(mote);
    const dustMat = new THREE.PointsMaterial({ color: 0xffd9b0, map: moteTex, size: 0.035, transparent: true, opacity: 0.5, depthWrite: false, blending: THREE.AdditiveBlending });
    const dust = new THREE.Points(dustGeo, dustMat);
    scene.add(dust);
    const drift = (dt: number) => {
      for (let i = 0; i < DUST; i++) {
        const k = i * 3 + 1;
        dustPos[k] += dustSpeed[i] * dt;
        if (dustPos[k] > 3.5) dustPos[k] = -1.5;
      }
      return true;
    };

    const r = replay(game.moves, game.start);
    const keys = game.moments.map((m) => m.ply);
    const plan = schedule(
      r,
      keys,
      game.moments.map((m) => m.headline.split(/\s+/).length),
    );
    // The knight of the hero shot: the king's knight, or any knight, of the colour that stands out
    // against the room: White's in the dark one, Black's in the light one.
    const start = r.squares[0];
    const knight = (color: "w" | "b", home: number) => {
      const k = r.pieces.findIndex((p, i) => p.kind === "n" && p.color === color && start[i] === home);
      return k >= 0 ? k : r.pieces.findIndex((p, i) => p.kind === "n" && p.color === color && start[i] >= 0);
    };
    const heroW = knight("w", 6);
    const heroB = knight("b", 62);
    let hero = look.current && heroB >= 0 ? heroB : heroW;

    // Square marks: the last move's two squares, and a key move's glow in its label's colour.
    const markGeo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    const mark = (color: number) => {
      const m = new THREE.Mesh(markGeo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
      m.position.y = 0.004;
      m.renderOrder = 1;
      scene.add(m);
      return m;
    };
    const markFrom = mark(0xffe2b0);
    const markTo = mark(0xffe2b0);
    const glow = mark(0xffffff);

    let pieces: THREE.Mesh[] = [];
    let geos: THREE.BufferGeometry[] = [];
    let heights: number[] = [];
    let ready = false;
    let mats: THREE.Material[] = [];

    void (async () => {
      try {
        const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
        const [g, white, black, boardMat] = await Promise.all([loadSet(), loadMaterial("white", aniso), loadMaterial("black", aniso), loadMaterial("board", aniso)]);
        if (disposed) return;
        geos = g;
        mats = [white, black, boardMat];
        heights = KINDS.map((_, i) => g[i].boundingBox!.max.y);
        const board = new THREE.Mesh(g[6], boardMat);
        board.receiveShadow = true;
        scene.add(board);
        pieces = r.pieces.map((p) => {
          const m = new THREE.Mesh(g[KINDS.indexOf(p.kind)], p.color === "w" ? white : black);
          m.castShadow = true;
          m.receiveShadow = true;
          scene.add(m);
          return m;
        });
        ready = true;
        runner.start();
      } catch {
        // No model, no stage: the page keeps its plain background.
      }
    })();

    // Where the mouse is, from -1 to 1 (a mouse or pen only: a tap would leave it stuck).
    const aim = { x: 0, y: 0, sx: 0, sy: 0 };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      aim.x = clamp((e.clientX / window.innerWidth) * 2 - 1, -1, 1);
      aim.y = clamp((e.clientY / window.innerHeight) * 2 - 1, -1, 1);
    };
    window.addEventListener("pointermove", onMove, { passive: true });

    let w = 1;
    let h = 1;
    const resize = () => {
      w = canvas.clientWidth || 1;
      h = canvas.clientHeight || 1;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
    };
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    resize();

    // ── Every frame ──
    const v = new THREE.Vector3();
    const camA = new THREE.Vector3();
    const camB = new THREE.Vector3();
    const tgtA = new THREE.Vector3();
    const tgtB = new THREE.Vector3();
    const focus = new THREE.Vector3();
    let shown: number | null = null;
    let clock = 0;
    let lastPin: number | null = null;
    // How far the room is into the light theme (eased, so a theme switch fades).
    let L = look.current ? 1 : 0;
    const roomDark = new THREE.Color(STAGE);
    const roomLight = new THREE.Color(STAGE_LIGHT);
    const skyDark = new THREE.Color(0x9db3c8);
    const groundDark = new THREE.Color(0x120c08);
    const skyLight = new THREE.Color(0xffffff);
    const groundLight = new THREE.Color(0xb9b4aa);
    let p = progress.current;
    let last = performance.now();
    let first = true;

    /** Where every piece stands at the replay's clock time `c`, and the key move on show. */
    const place = (c: number, t: number, lift: number) => {
      let at = 0;
      let beat: Beat | null = null;
      let u = 1;
      for (const b of plan.beats) {
        if (c < b.t0) break;
        beat = b;
        u = clamp((c - b.t0) / b.anim);
        at = b.to;
      }
      const moving = beat && u < 1 ? beat : null;
      const jump = moving && moving.to !== moving.from + 1;
      const base = r.squares[moving ? moving.from : at];
      const kinds = r.kinds[moving && u < (jump ? 0.5 : 0.92) ? moving.from : at];
      const move = moving && !jump ? r.moves[moving.from] : null;

      for (let i = 0; i < pieces.length; i++) {
        const m = pieces[i];
        const g = geos[KINDS.indexOf(kinds[i])];
        if (m.geometry !== g) m.geometry = g;
        const s0 = base[i];
        let x = sqX(Math.max(0, s0));
        let z = sqZ(Math.max(0, s0));
        let y = 0;
        let scale = s0 < 0 ? 0 : 1;
        if (jump && moving) {
          // A time-lapse: everything glides at once; pieces taken in between sink, taken ones
          // coming back (the rewind) rise.
          const s1 = r.squares[moving.to][i];
          const e = inOut(u);
          if (s0 >= 0 && s1 >= 0) {
            x = lerp(x, sqX(s1), e);
            z = lerp(z, sqZ(s1), e);
            y = s0 === s1 ? 0 : Math.sin(Math.PI * e) * 0.3;
          } else if (s0 >= 0) {
            scale = 1 - smooth(0.1, 0.6, u);
          } else if (s1 >= 0) {
            x = sqX(s1);
            z = sqZ(s1);
            scale = smooth(0.4, 0.9, u);
          }
        } else if (move && moving) {
          const mv = move.moves.find((q) => q[0] === i);
          if (mv) {
            const e = inOut(u);
            const d = Math.hypot(sqX(mv[2]) - sqX(mv[1]), sqZ(mv[2]) - sqZ(mv[1]));
            x = lerp(sqX(mv[1]), sqX(mv[2]), e);
            z = lerp(sqZ(mv[1]), sqZ(mv[2]), e);
            y = Math.sin(Math.PI * e) * (kinds[i] === "n" ? 0.55 : 0.12 + d * 0.05) * (moving.key ? 1.4 : 1);
          } else if (move.captured && move.captured[0] === i) {
            scale = 1 - smooth(0.6, 0.95, u);
            y = -smooth(0.6, 0.95, u) * 0.3;
          }
        }
        // The model's pieces face +z: White's are turned round to face Black.
        let turn = r.pieces[i].color === "w" ? Math.PI : 0;
        if (i === hero && lift > 0) {
          // Floating, three-quarters to the camera and looking towards the text, swaying; set
          // down facing the other side as the page scrolls.
          const bob = Math.sin(t * 0.9) * 0.06;
          y += lift * (FLOAT + bob);
          const face = Math.atan2(camera.position.x - x, camera.position.z - z) - 0.6;
          turn = lerp(turn, face + Math.sin(t * 0.32) * 0.38 + aim.sx * 0.35, lift);
          m.rotation.z = lift * Math.sin(t * 0.55) * 0.05;
          m.rotation.x = lift * aim.sy * 0.08;
        } else {
          m.rotation.z = 0;
          m.rotation.x = 0;
        }
        m.rotation.y = turn;
        m.position.set(x, y, z);
        m.scale.setScalar(Math.max(0.0001, scale));
        m.visible = scale > 0.001;
      }

      // The marks and the key move's badge.
      const lastMove = !moving && beat && beat.to === beat.from + 1 ? r.moves[beat.from] : null;
      const markOn = lastMove ? 0.11 : 0;
      if (lastMove) {
        const [, f, to] = lastMove.moves[0];
        markFrom.position.set(sqX(f), 0.004, sqZ(f));
        markTo.position.set(sqX(to), 0.004, sqZ(to));
      }
      (markFrom.material as THREE.MeshBasicMaterial).opacity = markOn;
      (markTo.material as THREE.MeshBasicMaterial).opacity = markOn;

      let moment: number | null = null;
      if (beat?.key && u > 0.85) {
        moment = keys.indexOf(beat.to);
        const held = c - beat.t0 - beat.anim;
        const fade = smooth(-0.15, 0.25, held) * (1 - smooth(beat.hold - 0.5, beat.hold, held));
        const [id, , to] = r.moves[beat.from].moves[0];
        const glowMat = glow.material as THREE.MeshBasicMaterial;
        glowMat.color.set(CLASS_INFO[game.moments[moment].cls].color);
        glowMat.opacity = fade * 0.5;
        glow.position.set(sqX(to), 0.005, sqZ(to));
        const el = badge.current;
        if (el) {
          v.set(sqX(to), heights[KINDS.indexOf(r.kinds[beat.to][id])] + 0.28, sqZ(to)).project(camera);
          el.style.transform = `translate3d(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * h}px, 0)`;
          el.style.opacity = String(fade);
        }
        if (fade <= 0.01) moment = null;
      } else {
        (glow.material as THREE.MeshBasicMaterial).opacity = 0;
        if (badge.current) badge.current.style.opacity = "0";
      }
      if (moment !== shown) {
        shown = moment;
        cb.current.onMoment(moment);
      }
    };

    const frame = (now: number) => {
      raf = 0;
      if (disposed || !ready) return;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const t = now / 1000;
      // Damped, so a jumpy scroll wheel still moves the camera smoothly.
      p += (progress.current - p) * (1 - Math.exp(-dt * 5));
      aim.sx += (aim.x - aim.sx) * (1 - Math.exp(-dt * 3));
      aim.sy += (aim.y - aim.sy) * (1 - Math.exp(-dt * 3));
      const e = inOut(smooth(0.04, 1, p));
      const lift = 1 - smooth(0.04, 0.5, p);

      // The replay runs once the knight is down; scrolling back to the top starts it over. A
      // pinned moment is played from the position before it, then held until let go.
      const pinned = pin.current;
      const pinBeat = pinned === null ? undefined : plan.beats.find((b) => b.key && b.to === keys[pinned]);
      if (pinBeat) {
        if (pinned !== lastPin) clock = pinBeat.t0;
        clock = Math.min(pinBeat.t0 + pinBeat.anim + 0.8, clock + dt);
      } else if (p > 0.5) clock = (clock + dt) % plan.total;
      else if (p < 0.12) clock = 0;
      lastPin = pinBeat ? pinned : null;

      // Hero shot: close on the floating knight. Whole board: above, from the knight's side (Black's
      // in the light room, seen from behind Black's pieces).
      hero = look.current && heroB >= 0 ? heroB : heroW;
      const side = hero >= 0 && r.pieces[hero].color === "b" ? -1 : 1;
      const hs = hero >= 0 ? start[hero] : 6;
      const kx = sqX(hs);
      const kz = sqZ(hs);
      const wide = camera.aspect >= 1;
      // Wide enough for the replay's heading beside the board, not above it.
      const beside = camera.aspect > 1.35;
      // The close-up follows the knight down as it lands.
      const ky = FLOAT * lift;
      tgtA.set(kx - 0.05, ky + 0.68, kz);
      // On a phone the knight fills the space above the text (--lp-band in globals.css), from under
      // the top bar to just over the text. A distance of 1.75 makes it 0.355 of the view's height.
      const band = Math.min(Math.max(280, h - 300), 0.62 * h);
      const back = wide ? 1 : (1.75 * 0.355 * h) / Math.max(150, band - 102);
      camA.set(kx + side * (2.5 * back + aim.sx * 0.12), ky + 0.12 - aim.sy * 0.08, kz + side * 3.15 * back);
      const fovB = 30;
      const tan = Math.tan(THREE.MathUtils.degToRad(fovB / 2));
      const dist = Math.max(6.4 / tan, 5.6 / (tan * camera.aspect)) * (beside ? 1.06 : wide ? 1.16 : 0.92);
      tgtB.set(0, -0.2, 0.35 * side);
      camB.set(0.48 * side, 0.95, 1.2 * side).normalize().multiplyScalar(dist).add(tgtB);
      camB.x += side * aim.sx * 0.25 * (1 - lift);
      camera.position.lerpVectors(camA, camB, e);
      focus.lerpVectors(tgtA, tgtB, e);
      camera.lookAt(focus);
      camera.fov = lerp(wide ? 23 : 30, fovB, e);
      // A lens shift puts the knight beside the text (right of it, or above it on a phone), and
      // the board beside the replay's heading (or under it).
      const shiftX = wide ? -w * lerp(0.2, beside ? 0.13 : 0, e) : 0;
      const shiftY = beside ? 0 : lerp(wide ? 0 : h / 2 - (42 + band) / 2, h * (wide ? -0.11 : -0.08), e);
      camera.setViewOffset(w, h, shiftX, shiftY, w, h);
      camera.updateProjectionMatrix();

      const fog = scene.fog as THREE.Fog;
      // The fog keeps its distance from the knight when the camera stands back.
      fog.near = lerp(3.2 * back, dist * 0.92, e);
      fog.far = lerp(11 * back, dist * 1.7, e);
      const fx = lerp(kx, 0, e);
      const fz = lerp(kz, 0.3 * side, e);
      // Hero shot: a key light low on the text's side, so the knight's far side falls into the dark
      // and the orange rim behind it draws its outline. Whole board: the key overhead.
      const fy = (FLOAT + 0.65) * lift * (1 - e);
      spot.position.set(fx + side * lerp(-3.2, -2.4, e), fy + lerp(3.6, 9, e), fz + side * lerp(3.4, 3.2, e));
      spot.target.position.set(fx, fy, fz);
      spot.angle = lerp(0.42, 0.6, e);
      rim.position.set(fx + side * lerp(1.2, -5, e), fy + lerp(1.6, 3.2, e), fz + side * lerp(-5.2, -6.5, e));
      rim.target.position.set(fx, fy + 0.4, fz);
      rim.intensity = lerp(3.2, 1.6, e);
      fill.intensity = lerp(0.08, 0.22, e);
      // The light room: the page's colour all round, daylight from above instead of a spot in the
      // dark, the rim and the dust nearly gone.
      L += ((look.current ? 1 : 0) - L) * (1 - Math.exp(-dt * 6));
      (scene.background as THREE.Color).lerpColors(roomDark, roomLight, L);
      fog.color.lerpColors(roomDark, roomLight, L).multiplyScalar(1 + 0.32 * L);
      fog.near *= 1 + 0.6 * L;
      fog.far *= 1 + 1.6 * L;
      fill.color.lerpColors(skyDark, skyLight, L);
      fill.groundColor.lerpColors(groundDark, groundLight, L);
      fill.intensity = lerp(fill.intensity, lerp(0.55, 0.3, e), L);
      spot.intensity = lerp(3.2, 3.6, L);
      rim.intensity = lerp(rim.intensity, rim.intensity * 0.35, L);
      scene.environmentIntensity = lerp(0.24, 0.28, L);
      dust.position.set(fx, fy, fz);
      dustMat.opacity = 0.55 * (1 - e * 0.6) * (1 - L);
      dust.rotation.y = t * 0.012;
      (dust.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = drift(dt);

      place(clock, t, lift);
      renderer.render(scene, camera);
      if (first) {
        first = false;
        cb.current.onReady();
      }
      if (runner.active) raf = requestAnimationFrame(frame);
    };
    runner.start = () => {
      if (!raf && !disposed && ready) {
        last = performance.now();
        raf = requestAnimationFrame(frame);
      }
    };

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      runner.start = () => {};
      window.removeEventListener("pointermove", onMove);
      ro.disconnect();
      geos.forEach((g) => g.dispose());
      markGeo.dispose();
      dustGeo.dispose();
      dustMat.dispose();
      moteTex.dispose();
      for (const m of mats) {
        const s = m as THREE.MeshStandardMaterial;
        s.map?.dispose();
        s.normalMap?.dispose();
        s.aoMap?.dispose();
        s.dispose();
      }
      scene.environment?.dispose();
      renderer.dispose();
    };
  }, [game, progress, badge, pin]);

  return <canvas ref={canvasRef} className="lp-canvas" aria-hidden />;
}
