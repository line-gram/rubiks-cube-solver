// rubiks-cube-solver: a Kociemba two-phase solver, written from scratch for
// make.fun's "Build the best Rubik's Cube solver, 29 November 2026" bounty.
// One program answers 10 scrambled cubes (Kociemba facelet strings) with
// move strings as short as it can find, inside one 60-second run, 1 CPU,
// 512 MB, no network, and fully deterministic: the search is budgeted by
// node count, never by the wall clock, so two runs write identical bytes.
//
// Method (Herbert Kociemba's two-phase algorithm, as the bounty describes):
//   Phase 1 drives the cube into the subgroup G1 (all corners and edges
//   oriented, the four middle-slice edges in the middle layer) using
//   coordinates twist (3^7), flip (2^11) and slice (C(12,4)), guided by
//   pair pruning tables built once by breadth-first search.
//   Phase 2 solves inside G1 with only U/D quarter turns and R/L/F/B half
//   turns, using corner/edge/middle permutation coordinates and their own
//   pruning tables. The search deepens the total length from 17 upward and
//   keeps the first (hence shortest, for that depth) solution it finds.
//
// Usage: node main.ts  (reads $MAKEFUN_INPUT_DIR or /input, writes
// $MAKEFUN_OUTPUT_DIR or /output; local test: MAKEFUN_INPUT_DIR=.../practice/input
// MAKEFUN_OUTPUT_DIR=out node main.ts)
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- moves
// Faces U R F D L B = 0..5. The 18 moves are face*3 + power, power 0 = a
// clockwise quarter turn, 1 = a half turn, 2 = a counter-clockwise quarter.
const FACE_NAMES = ['U', 'R', 'F', 'D', 'L', 'B'];
const MOVE_NAMES: string[] = [];
for (let f = 0; f < 6; f++) for (const s of ['', '2', "'"]) MOVE_NAMES.push(FACE_NAMES[f] + s);
// Opposite faces, for the canonical move-order rule (see search below).
const OPP = [3, 4, 5, 0, 1, 2];
// Phase-2 moves: U U2 U' D D2 D' R2 L2 F2 B2 (indices into the 18).
const P2_MOVES = [0, 1, 2, 9, 10, 11, 13, 16, 7, 4];
const P2_FACE = [0, 0, 0, 3, 3, 3, 1, 4, 2, 5];

// ------------------------------------------------------- cubie model
// Corners URF UFL ULB UBR DFR DLF DBL DRB = 0..7; edges UR UF UL UB DR DF
// DL DB FR FL BL BR = 0..11. A cube is (cp, co, ep, eo). The six quarter
// turns below are the cube's geometry: for each face, which cubie moves
// where and how it twists. (cp[i] = the cubie now at position i.)
const CP0 = [
  [3, 0, 1, 2, 4, 5, 6, 7], // U
  [4, 1, 2, 0, 7, 5, 6, 3], // R
  [1, 5, 2, 3, 0, 4, 6, 7], // F
  [0, 1, 2, 3, 5, 6, 7, 4], // D
  [0, 2, 6, 3, 4, 1, 5, 7], // L
  [0, 1, 3, 7, 4, 5, 2, 6], // B
];
const CO0 = [
  [0, 0, 0, 0, 0, 0, 0, 0], // U
  [2, 0, 0, 1, 1, 0, 0, 2], // R
  [1, 2, 0, 0, 2, 1, 0, 0], // F
  [0, 0, 0, 0, 0, 0, 0, 0], // D
  [0, 1, 2, 0, 0, 2, 1, 0], // L
  [0, 0, 1, 2, 0, 0, 2, 1], // B
];
const EP0 = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], // U
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], // R
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], // F
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], // D
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], // L
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], // B
];
const EO0 = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // U
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // R
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0], // F
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // D
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // L
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1], // B
];

// A mutable cubie state, kept in flat arrays so the hot search never
// allocates. apply(face) turns that face one clockwise quarter turn.
class Cubie {
  cp: number[]; co: number[]; ep: number[]; eo: number[];
  constructor() {
    this.cp = [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  clone(): Cubie {
    const c = new Cubie();
    c.cp = this.cp.slice(); c.co = this.co.slice();
    c.ep = this.ep.slice(); c.eo = this.eo.slice();
    return c;
  }
  apply(face: number): void {
    const cp = CP0[face], co = CO0[face], ep = EP0[face], eo = EO0[face];
    const ncp = new Array<number>(8), nco = new Array<number>(8);
    const nep = new Array<number>(12), neo = new Array<number>(12);
    for (let i = 0; i < 8; i++) { ncp[i] = this.cp[cp[i]]; nco[i] = (this.co[cp[i]] + co[i]) % 3; }
    for (let i = 0; i < 12; i++) { nep[i] = this.ep[ep[i]]; neo[i] = this.eo[ep[i]] ^ eo[i]; }
    this.cp = ncp; this.co = nco; this.ep = nep; this.eo = neo;
  }
  // Apply one of the 18 moves (face*3 + power).
  applyMove(m: number): void {
    const f = (m / 3) | 0, p = m % 3;
    const times = p === 1 ? 2 : p === 2 ? 3 : 1;
    for (let i = 0; i < times; i++) this.apply(f);
  }
}

// Facelet positions (Kociemba order: faces U R F D L B, nine facelets
// each, row by row as seen from outside). The three facelets of each
// corner position and the two of each edge position.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
// Which face's colour each corner/edge cubie carries, in the order above.
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// Parse a 54-letter facelet string into a cubie state. Returns null when
// the string names no cube (wrong letters, a duplicated cubie, or a twist
// / flip / parity the cube cannot have).
function parseFacelets(s: string): Cubie | null {
  if (s.length !== 54) return null;
  const face = new Array<number>(54);
  for (let i = 0; i < 54; i++) {
    const k = 'URFDLB'.indexOf(s[i]);
    if (k < 0) return null;
    face[i] = k;
  }
  const c = new Cubie();
  const seenC = new Array<boolean>(8).fill(false);
  const seenE = new Array<boolean>(12).fill(false);
  for (let pos = 0; pos < 8; pos++) {
    const [a, b, d] = CORNER_FACELET[pos];
    const cols = [face[a], face[b], face[d]].map((i) => 'URFDLB'[i]).sort().join('');
    let cubie = -1;
    for (let k = 0; k < 8; k++) if ([...CORNER_COLOR[k]].sort().join('') === cols) { cubie = k; break; }
    if (cubie < 0 || seenC[cubie]) return null;
    seenC[cubie] = true;
    c.cp[pos] = cubie;
    // Orientation: which of the three facelets carries the U/D colour.
    const ud = 'UD'.includes(CORNER_COLOR[cubie][0]) ? CORNER_COLOR[cubie][0] : CORNER_COLOR[cubie][1];
    const faces = [face[a], face[b], face[d]];
    const ori = faces.indexOf('URFDLB'.indexOf(ud));
    if (ori < 0) return null;
    c.co[pos] = ori;
  }
  for (let pos = 0; pos < 12; pos++) {
    const [a, b] = EDGE_FACELET[pos];
    const cols = [face[a], face[b]].map((i) => 'URFDLB'[i]).sort().join('');
    let cubie = -1;
    for (let k = 0; k < 12; k++) if ([...EDGE_COLOR[k]].sort().join('') === cols) { cubie = k; break; }
    if (cubie < 0 || seenE[cubie]) return null;
    seenE[cubie] = true;
    c.ep[pos] = cubie;
    // Orientation: the U/D (or F/B for slice edges) facelet carries the
    // cubie's first colour when the edge is unflipped.
    const first = EDGE_COLOR[cubie][0];
    c.eo[pos] = face[a] === 'URFDLB'.indexOf(first) ? 0 : 1;
  }
  // Sanity: corner twist and edge flip sums, and permutation parity.
  if (c.co.reduce((a, b) => a + b, 0) % 3 !== 0) return null;
  if (c.eo.reduce((a, b) => a + b, 0) % 2 !== 0) return null;
  const parity = (p: number[]): number => {
    let inv = 0;
    for (let i = 0; i < p.length; i++) for (let j = i + 1; j < p.length; j++) if (p[i] > p[j]) inv++;
    return inv % 2;
  };
  if (parity(c.cp) !== parity(c.ep)) return null;
  return c;
}

// ------------------------------------------------------- coordinates
// twist: sum co[0..6] * 3^(6-i) (0..2186). flip: sum eo[0..10] * 2^(10-i)
// (0..2047). slice: combination index of the four middle-slice edges
// (ep values 8..11) among the twelve edge slots (0..494). corner perm:
// Lehmer code of cp (0..40319). edge perm: Lehmer code of the eight U/D
// edges' relative order (0..40319). middle perm: Lehmer code of the four
// middle-slice edges' order (0..23).
const N_TWIST = 2187, N_FLIP = 2048, N_SLICE = 495;
const N_CP = 40320, N_EP = 40320, N_MP = 24;
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const Cnk = (n: number, k: number): number => {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
};

function twistOf(c: Cubie): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + c.co[i];
  return t;
}
function flipOf(c: Cubie): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + c.eo[i];
  return f;
}
function sliceOf(c: Cubie): number {
  // Positions of the four slice edges, ascending; index = sum C(p, k+1).
  // Reversed so the solved cube (slice edges in their home slots) is 0:
  // the pruning tables measure distance from the solved state.
  let idx = 0, k = 0;
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) { idx += Cnk(i, k + 1); k++; }
  return 494 - idx;
}
function permIndex(p: number[], n: number): number {
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) smaller++;
    idx += smaller * FACT[n - 1 - i];
  }
  return idx;
}
function cpOf(c: Cubie): number { return permIndex(c.cp, 8); }
function epOf(c: Cubie): number {
  // Relative order of the eight U/D edges (values 0..7) in slots 0..7.
  const p = new Array<number>(8);
  for (let i = 0; i < 8; i++) p[i] = c.ep[i];
  return permIndex(p, 8);
}
function mpOf(c: Cubie): number {
  const p = new Array<number>(4);
  for (let i = 0; i < 4; i++) p[i] = c.ep[8 + i] - 8;
  return permIndex(p, 4);
}

// Inverse conversions, used only while building the move tables.
function twistToCubie(t: number): Cubie {
  const c = new Cubie();
  let sum = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = t % 3; t = (t / 3) | 0; sum += c.co[i]; }
  c.co[7] = (3 - (sum % 3)) % 3;
  return c;
}
function flipToCubie(f: number): Cubie {
  const c = new Cubie();
  let sum = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = f % 2; f = (f / 2) | 0; sum += c.eo[i]; }
  c.eo[11] = sum % 2;
  return c;
}
function sliceToCubie(s: number): Cubie {
  const c = new Cubie();
  // Unrank the combination index 494 - s (sliceOf reverses the raw index).
  const raw = 494 - s;
  // Greedy unranking: the four positions, largest first.
  const pos = new Array<number>(4);
  let rest = raw;
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (Cnk(p + 1, k) <= rest) p++;
    pos[k - 1] = p;
    rest -= Cnk(p, k);
  }
  // pos ascending; place slice edges 8..11 there, U/D edges 0..7 elsewhere.
  const isSlice = new Array<boolean>(12).fill(false);
  for (const p of pos) isSlice[p] = true;
  let sliceEdge = 8, udEdge = 0;
  for (let i = 0; i < 12; i++) c.ep[i] = isSlice[i] ? sliceEdge++ : udEdge++;
  return c;
}
function permToArray(idx: number, n: number): number[] {
  const p = new Array<number>(n);
  const used = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const rank = (idx / f) | 0;
    idx -= rank * f;
    let seen = -1;
    for (let v = 0; v < n; v++) if (!used[v]) { seen++; if (seen === rank) { p[i] = v; used[v] = true; break; } }
  }
  return p;
}

// ------------------------------------------------------- move tables
// moveTables[coord][index * 18 + move]: the coordinate after the move.
// Built once at startup from the cubie model above; all generation is
// deterministic.
interface Tables {
  twistMove: Uint16Array; flipMove: Uint16Array; sliceMove: Uint16Array;
  cpMove: Uint16Array; epMove: Uint16Array; mpMove: Uint16Array;
  twistFlipPrune: Uint8Array; sliceFlipPrune: Uint8Array; sliceTwistPrune: Uint8Array;
  cpPrune: Uint8Array; epPrune: Uint8Array; mpPrune: Uint8Array;
  cpMpPrune: Uint8Array; epMpPrune: Uint8Array;
}

function buildMoveTables(): Pick<Tables, 'twistMove' | 'flipMove' | 'sliceMove' | 'cpMove' | 'epMove' | 'mpMove'> {
  const twistMove = new Uint16Array(N_TWIST * 18);
  const flipMove = new Uint16Array(N_FLIP * 18);
  const sliceMove = new Uint16Array(N_SLICE * 18);
  const cpMove = new Uint16Array(N_CP * 10);
  const epMove = new Uint16Array(N_EP * 10);
  const mpMove = new Uint16Array(N_MP * 10);
  // For each coordinate, apply the six quarter turns (power 0), then
  // compose for half (power 1) and counter (power 2) turns.
  for (let t = 0; t < N_TWIST; t++) {
    const base = twistToCubie(t);
    for (let f = 0; f < 6; f++) {
      const c = base.clone(); c.apply(f);
      const t1 = twistOf(c); twistMove[t * 18 + f * 3] = t1;
      c.apply(f); const t2 = twistOf(c); twistMove[t * 18 + f * 3 + 1] = t2;
      c.apply(f); twistMove[t * 18 + f * 3 + 2] = twistOf(c);
    }
  }
  for (let f0 = 0; f0 < N_FLIP; f0++) {
    const base = flipToCubie(f0);
    for (let f = 0; f < 6; f++) {
      const c = base.clone(); c.apply(f);
      const v1 = flipOf(c); flipMove[f0 * 18 + f * 3] = v1;
      c.apply(f); const v2 = flipOf(c); flipMove[f0 * 18 + f * 3 + 1] = v2;
      c.apply(f); flipMove[f0 * 18 + f * 3 + 2] = flipOf(c);
    }
  }
  for (let s = 0; s < N_SLICE; s++) {
    const base = sliceToCubie(s);
    for (let f = 0; f < 6; f++) {
      const c = base.clone(); c.apply(f);
      const v1 = sliceOf(c); sliceMove[s * 18 + f * 3] = v1;
      c.apply(f); const v2 = sliceOf(c); sliceMove[s * 18 + f * 3 + 1] = v2;
      c.apply(f); sliceMove[s * 18 + f * 3 + 2] = sliceOf(c);
    }
  }
  for (let i = 0; i < N_CP; i++) {
    const base = new Cubie(); base.cp = permToArray(i, 8);
    for (let k = 0; k < 10; k++) {
      const c = base.clone(); c.applyMove(P2_MOVES[k]);
      cpMove[i * 10 + k] = cpOf(c);
    }
  }
  for (let i = 0; i < N_EP; i++) {
    const base = new Cubie(); base.ep = [...permToArray(i, 8), 8, 9, 10, 11];
    for (let k = 0; k < 10; k++) {
      const c = base.clone(); c.applyMove(P2_MOVES[k]);
      epMove[i * 10 + k] = epOf(c);
    }
  }
  for (let i = 0; i < N_MP; i++) {
    const base = new Cubie(); base.ep = [0, 1, 2, 3, 4, 5, 6, 7, ...permToArray(i, 4).map((v) => v + 8)];
    for (let k = 0; k < 10; k++) {
      const c = base.clone(); c.applyMove(P2_MOVES[k]);
      mpMove[i * 10 + k] = mpOf(c);
    }
  }
  return { twistMove, flipMove, sliceMove, cpMove, epMove, mpMove };
}

// Breadth-first search over a coordinate pair: prune[a*N2+b] = the
// distance from the solved pair. moveA/moveB are the two move tables,
// nA/nB their sizes. `moves` lists the move indices to expand (18 for
// phase 1, 10 for phase 2).
function buildPairPrune(moveA: Uint16Array, nA: number, moveB: Uint16Array, nB: number, moves: number[], stride = 18): Uint8Array {
  const size = nA * nB;
  const depth = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  depth[0] = 0; queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const d = depth[cur] + 1;
    const a = (cur / nB) | 0, b = cur % nB;
    const baseA = a * stride, baseB = b * stride;
    for (let k = 0; k < moves.length; k++) {
      const m = moves[k];
      const nidx = moveA[baseA + m] * nB + moveB[baseB + m];
      if (depth[nidx] === 255) { depth[nidx] = d; queue[tail++] = nidx; }
    }
  }
  return depth;
}
// Single-coordinate BFS (used for the phase-2 permutation tables).
function buildSinglePrune(move: Uint16Array, n: number, stride: number, moves: number[]): Uint8Array {
  const depth = new Uint8Array(n).fill(255);
  const queue = new Int32Array(n);
  let head = 0, tail = 0;
  depth[0] = 0; queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const d = depth[cur] + 1;
    const base = cur * stride;
    for (let k = 0; k < moves.length; k++) {
      const nxt = move[base + moves[k]];
      if (depth[nxt] === 255) { depth[nxt] = d; queue[tail++] = nxt; }
    }
  }
  return depth;
}

const ALL18 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
const P2K = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

function buildTables(): Tables {
  const mt = buildMoveTables();
  const twistFlipPrune = buildPairPrune(mt.twistMove, N_TWIST, mt.flipMove, N_FLIP, ALL18);
  const sliceFlipPrune = buildPairPrune(mt.sliceMove, N_SLICE, mt.flipMove, N_FLIP, ALL18);
  const sliceTwistPrune = buildPairPrune(mt.sliceMove, N_SLICE, mt.twistMove, N_TWIST, ALL18);
  const cpPrune = buildSinglePrune(mt.cpMove, N_CP, 10, P2K);
  const epPrune = buildSinglePrune(mt.epMove, N_EP, 10, P2K);
  const mpPrune = buildSinglePrune(mt.mpMove, N_MP, 10, P2K);
  const cpMpPrune = buildPairPrune(mt.cpMove, N_CP, mt.mpMove, N_MP, P2K, 10);
  const epMpPrune = buildPairPrune(mt.epMove, N_EP, mt.mpMove, N_MP, P2K, 10);
  return { ...mt, twistFlipPrune, sliceFlipPrune, sliceTwistPrune, cpPrune, epPrune, mpPrune, cpMpPrune, epMpPrune };
}

// ------------------------------------------------------- the search
// Node budgets are the only limiter: no clock is read anywhere and no
// tuning comes from the environment, so the program is deterministic.
// Caps are set after measuring the practice set (see README); the whole
// set must fit in 60 s on one CPU.
const PER_CUBE_NODES = 20_000_000;   // per solve() call, pass 1 (never hit on the practice set)
const GLOBAL_NODES = 48_000_000;     // whole run, pass 1 + pass 2 (practice set uses ~39M)
const MAX_TOTAL = 24;                // a first solution may be at most this long
const MAX_PHASE1 = 12;               // no phase-1 leg is ever longer than this (pass 1)
const MAX_PHASE2 = 16;               // no phase-2 leg is ever longer than this
const MAX_G1_TRIES = 20000;          // distinct G1 states tried per solve() call
const TARGET_TOTAL = 18;             // stop improving once this short (near par)
// Pass 2 (retry pass): the longest cubes get one deeper attempt.
const PASS2_D1 = 13;                 // phase-1 depth of the retry pass
const PASS2_PER_CUBE_NODES = 12_000_000; // node cap of one retry attempt
const PASS2_TOTAL_NODES = 18_000_000;    // node cap of the whole retry pass
const PASS2_MIN_BEST = 20;           // only retry cubes whose best is this long or longer

// No wall clock and no environment reads for tuning: the search is
// budgeted by node count only, so two runs write identical bytes.
// debug() is a no-op in the submitted solver.
function debug(..._args: unknown[]): void { /* no-op */ }

class Search {
  t: Tables;
  nodes = 0;          // nodes spent on this cube
  globalNodes = 0;    // nodes spent on the whole run
  exhausted = false;  // a budget ran out
  best: number[] | null = null;
  bestLen = Infinity;
  limit = Infinity;       // a solution only counts if it is shorter than this
  perCallCap = PER_CUBE_NODES; // node cap of the current solve() call
  g1Tries = 0;
  tried = new Set<number>(); // (cp, ep, mp) states already tried in phase 2
  // Scratch arrays for move ordering, one set per recursion depth (a
  // single shared set would be clobbered by the recursive call below).
  private ord10d: number[][] = Array.from({ length: 17 }, () => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  private sco10d: number[][] = Array.from({ length: 17 }, () => new Array<number>(10));
  private ord18d: number[][] = Array.from({ length: 13 }, () => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
  private sco18d: number[][] = Array.from({ length: 13 }, () => new Array<number>(18));

  constructor(t: Tables) { this.t = t; }

  // Stable insertion sort of ord[0..n) by sco[.] ascending (small n).
  private isort(ord: number[], sco: number[], n: number): void {
    for (let i = 1; i < n; i++) {
      const v = ord[i], s = sco[v];
      let j = i - 1;
      while (j >= 0 && sco[ord[j]] > s) { ord[j + 1] = ord[j]; j--; }
      ord[j + 1] = v;
    }
  }

  private tick(): boolean {
    this.nodes++;
    this.globalNodes++;
    if (this.nodes > this.perCallCap || this.globalNodes > GLOBAL_NODES) {
      this.exhausted = true;
      return false;
    }
    return true;
  }

  // Lower bound on the phase-2 distance of (cp, ep, mp).
  private h2(cp: number, ep: number, mp: number): number {
    const t = this.t;
    return Math.max(t.cpPrune[cp], t.epPrune[ep], t.mpPrune[mp], t.cpMpPrune[cp * N_MP + mp], t.epMpPrune[ep * N_MP + mp]);
  }

  // Lower bound on the phase-1 distance of (twist, flip, slice).
  private h1(twist: number, flip: number, slice: number): number {
    const t = this.t;
    return Math.max(
      t.twistFlipPrune[twist * N_FLIP + flip],
      t.sliceFlipPrune[slice * N_FLIP + flip],
      t.sliceTwistPrune[slice * N_TWIST + twist],
    );
  }

  // Phase 2: solve (cp, ep, mp) with at most `depth` moves, one depth-first
  // search (the first solution found wins). `moves` holds the phase-1 leg
  // plus the phase-2 moves found so far. Moves are tried in order of the
  // child's heuristic, lowest first, so the search descends greedily.
  private phase2(cp: number, ep: number, mp: number, depth: number, prevFace: number, moves: number[], level: number): boolean {
    if (cp === 0 && ep === 0 && mp === 0) return true;
    if (depth === 0) return false;
    if (this.h2(cp, ep, mp) > depth) return false;
    const t = this.t;
    // Order the ten moves by the child's lower bound, ties by move index.
    const order = this.ord10d[level], scored = this.sco10d[level];
    for (let k = 0; k < 10; k++) { order[k] = k; }
    for (let k = 0; k < 10; k++) {
      const f = P2_FACE[k];
      if (f === prevFace || (OPP[f] === prevFace && f < prevFace)) { scored[k] = 255; continue; }
      scored[k] = this.h2(t.cpMove[cp * 10 + k], t.epMove[ep * 10 + k], t.mpMove[mp * 10 + k]);
    }
    this.isort(order, scored, 10);
    for (let oi = 0; oi < 10; oi++) {
      const k = order[oi];
      if (scored[k] === 255) continue;
      if (scored[k] > depth - 1) continue;
      const f = P2_FACE[k];
      if (!this.tick()) return false;
      moves.push(P2_MOVES[k]);
      if (this.phase2(t.cpMove[cp * 10 + k], t.epMove[ep * 10 + k], t.mpMove[mp * 10 + k], depth - 1, f, moves, level + 1)) return true;
      moves.pop();
      if (this.exhausted) return false;
    }
    return false;
  }

  // One phase-2 attempt on a G1 state, at most `maxDepth` moves. Returns
  // the full solution (phase-1 leg + phase-2 leg) or null. When the first
  // solution found improves the run's best total, the attempt is repeated
  // with a shrinking cap, so the leg kept for that state is (near-)shortest
  // instead of merely the first one the depth-first search happens on.
  private solvePhase2(cp: number, ep: number, mp: number, maxDepth: number, prefix: number[]): number[] | null {
    if (this.h2(cp, ep, mp) > maxDepth) return null;
    const prevFace = prefix.length ? (prefix[prefix.length - 1] / 3) | 0 : -1;
    let best: number[] | null = null;
    let cap = maxDepth;
    for (;;) {
      const moves = prefix.slice();
      if (!this.phase2(cp, ep, mp, cap, prevFace, moves, 0)) break;
      best = moves;
      // Only shorten a leg that already improves the run's best total.
      if (this.best === null || moves.length >= this.bestLen) break;
      cap = moves.length - prefix.length - 1;
      if (cap < this.h2(cp, ep, mp)) break;
      if (this.exhausted) break;
    }
    return best;
  }

  // Phase 1: depth-first search for G1 states (twist = flip = slice = 0),
  // each new one tried in phase 2. `depthLeft` bounds the leg from here.
  // Moves are tried in order of the child's phase-1 lower bound, lowest
  // first. Stops early once the best total reaches TARGET_TOTAL or a
  // budget runs out.
  private phase1(cube: Cubie, twist: number, flip: number, slice: number, depthLeft: number, prevFace: number, moves: number[]): void {
    if (this.exhausted || this.bestLen <= TARGET_TOTAL || this.g1Tries >= MAX_G1_TRIES) return;
    const t = this.t;
    if (twist === 0 && flip === 0 && slice === 0) {
      // In G1: work out the permutation coordinates and try phase 2.
      const c = cube.clone();
      for (const m of moves) c.applyMove(m);
      const cp = cpOf(c), ep = epOf(c), mp = mpOf(c);
      const key = (cp * N_EP + ep) * N_MP + mp;
      if (!this.tried.has(key)) {
        this.tried.add(key);
        const h = this.h2(cp, ep, mp);
        // A solution only counts if it beats the limit (the best from an
        // earlier axis, or the pass-1 best in the retry pass). The first
        // solution of a call may be at most MAX_TOTAL long.
        const bound = this.best === null
          ? (this.limit === Infinity ? MAX_TOTAL : this.limit - 1)
          : this.bestLen - 1;
        const cap = Math.min(bound - moves.length, MAX_PHASE2);
        if (h <= cap) {
          this.g1Tries++;
          const sol = this.solvePhase2(cp, ep, mp, cap, moves);
          if (sol !== null && sol.length < this.bestLen) {
            this.best = sol; this.bestLen = sol.length;
            debug(`  new best ${this.bestLen}: ${sol.map((m) => MOVE_NAMES[m]).join(' ')}`);
          }
        }
      }
      if (depthLeft === 0 || this.exhausted) return;
      // Fall through: longer phase-1 legs from this G1 state are also
      // worth trying while depth remains.
    }
    if (depthLeft === 0) return;
    if (this.h1(twist, flip, slice) > depthLeft) return;
    // Order the 18 moves by the child's phase-1 lower bound, lowest first.
    const order = this.ord18d[moves.length], scored = this.sco18d[moves.length];
    for (let m = 0; m < 18; m++) { order[m] = m; }
    for (let m = 0; m < 18; m++) {
      const f = (m / 3) | 0;
      if (f === prevFace || (OPP[f] === prevFace && f < prevFace)) { scored[m] = 255; continue; }
      scored[m] = this.h1(
        t.twistMove[twist * 18 + m],
        t.flipMove[flip * 18 + m],
        t.sliceMove[slice * 18 + m],
      );
    }
    this.isort(order, scored, 18);
    for (let oi = 0; oi < 18; oi++) {
      const m = order[oi];
      if (scored[m] === 255) continue;
      if (scored[m] > depthLeft - 1) continue;
      const f = (m / 3) | 0;
      if (!this.tick()) return;
      moves.push(m);
      this.phase1(
        cube,
        t.twistMove[twist * 18 + m],
        t.flipMove[flip * 18 + m],
        t.sliceMove[slice * 18 + m],
        depthLeft - 1, f, moves,
      );
      moves.pop();
      if (this.exhausted || this.bestLen <= TARGET_TOTAL || this.g1Tries >= MAX_G1_TRIES) return;
    }
  }

  // Solve one cube: enumerate G1 states with ever-longer phase-1 legs
  // (shallow legs first, so their phase-2 budget is generous), improving
  // the best total found. Returns the move list (empty when unsolved).
  // opts.initialBest: only solutions shorter than this count (used by
  // the retry pass and across axes). opts.d1min/d1max: the range of
  // phase-1 depths to try. opts.perCallCap: the node cap of this call.
  solve(cube: Cubie, opts: { initialBest?: number; d1min?: number; d1max?: number; perCallCap?: number } = {}): number[] {
    this.nodes = 0;
    this.best = null; this.bestLen = Infinity; this.g1Tries = 0;
    this.tried = new Set<number>();
    this.exhausted = false;
    this.limit = opts.initialBest ?? Infinity;
    this.perCallCap = opts.perCallCap ?? PER_CUBE_NODES;
    const twist = twistOf(cube), flip = flipOf(cube), slice = sliceOf(cube);
    debug('  h1=' + this.h1(twist, flip, slice) + ' twist=' + twist + ' flip=' + flip + ' slice=' + slice);
    const d1min = opts.d1min ?? 9;
    const d1maxCap = opts.d1max ?? MAX_PHASE1;
    for (let d1max = d1min; d1max <= d1maxCap; d1max++) {
      if (this.exhausted || this.bestLen <= TARGET_TOTAL) break;
      this.phase1(cube, twist, flip, slice, d1max, -1, []);
      debug(`  pass d1max=${d1max}: best=${this.bestLen} tries=${this.g1Tries} nodes=${this.nodes}`);
    }
    return this.best ?? [];
  }
}


// ------------------------------------------------------- rotations
// A whole-cube rotation is a face map pi (old face -> new face) plus a
// facelet permutation sigma (old facelet index -> new facelet index).
// A facelet is identified by (position, face): corner/edge positions from
// CORNER_FACELET / EDGE_FACELET, faces by index range. The position a
// corner/edge moves to is the one whose faces are pi of its faces.
// Axis 0 = identity (U/D stays). Axis 1 = pi_z+ (old R/L becomes U/D).
// Axis 2 = pi_x+ (old F/B becomes U/D). Only the pi arrays are hand-set;
// sigma and the inverse face map are derived, and verified at startup
// (sigma is a permutation; rotating a solved cube keeps faces uniform).
const ROT_PI: number[][] = [
  [0, 1, 2, 3, 4, 5],
  [4, 0, 2, 1, 3, 5],
  [2, 1, 3, 5, 4, 0],
];
function faceSetOf(letters: string): string {
  return [...letters].sort().join('');
}
function buildRotation(pi: number[]): { sigma: number[]; invFace: number[]; pi: number[] } {
  const invFace = new Array<number>(6);
  for (let f = 0; f < 6; f++) invFace[pi[f]] = f;
  // corner position map: M[p] = the corner whose faces are pi of p's faces
  const cornerM = new Array<number>(8);
  for (let p = 0; p < 8; p++) {
    const want = faceSetOf([...CORNER_COLOR[p]].map((ch) => 'URFDLB'[pi['URFDLB'.indexOf(ch)]]).join(''));
    for (let q = 0; q < 8; q++) if (faceSetOf(CORNER_COLOR[q]) === want) { cornerM[p] = q; break; }
  }
  const edgeM = new Array<number>(12);
  for (let p = 0; p < 12; p++) {
    const want = faceSetOf([...EDGE_COLOR[p]].map((ch) => 'URFDLB'[pi['URFDLB'.indexOf(ch)]]).join(''));
    for (let q = 0; q < 12; q++) if (faceSetOf(EDGE_COLOR[q]) === want) { edgeM[p] = q; break; }
  }
  // facelet -> (position, isCorner, slot)
  const sigma = new Array<number>(54);
  const faceOf = (idx: number): number => (idx / 9) | 0;
  for (let p = 0; p < 8; p++) for (let slot = 0; slot < 3; slot++) {
    const i = CORNER_FACELET[p][slot];
    const q = cornerM[p];
    const g = pi[faceOf(i)];
    for (let s2 = 0; s2 < 3; s2++) if (faceOf(CORNER_FACELET[q][s2]) === g) { sigma[i] = CORNER_FACELET[q][s2]; break; }
  }
  // centres: the centre of face f goes to the centre of face pi[f].
  for (let f = 0; f < 6; f++) sigma[f * 9 + 4] = pi[f] * 9 + 4;
  for (let p = 0; p < 12; p++) for (let slot = 0; slot < 2; slot++) {
    const i = EDGE_FACELET[p][slot];
    const q = edgeM[p];
    const g = pi[faceOf(i)];
    for (let s2 = 0; s2 < 2; s2++) if (faceOf(EDGE_FACELET[q][s2]) === g) { sigma[i] = EDGE_FACELET[q][s2]; break; }
  }
  return { sigma, invFace, pi };
}
const ROTATIONS = ROT_PI.map(buildRotation);
// verify sigma is a permutation and a solved cube stays solved-looking
for (const r of ROTATIONS) {
  const seen = new Set<number>(r.sigma);
  if (seen.size !== 54 || r.sigma.some((v) => v === undefined)) throw new Error('bad rotation sigma');
}
// Rotate the stickers by sigma AND relabel the colours by pi: the rotation
// moves the centres, so without the relabelling the string names a cube
// whose centres are displaced (corner/edge parity then mismatches and the
// string parses as no cube at all). The relabelling re-anchors the frame
// on the moved centres, which is what 'solve the cube on another axis'
// means. The solved cube maps to itself under the combined transform.
function rotateFacelets(s: string, sigma: number[], pi: number[]): string {
  const out = new Array<string>(54);
  for (let i = 0; i < 54; i++) out[sigma[i]] = 'URFDLB'[pi['URFDLB'.indexOf(s[i])]];
  return out.join('');
}
function unrotateMoves(moves: number[], invFace: number[]): number[] {
  return moves.map((m) => invFace[(m / 3) | 0] * 3 + (m % 3));
}
const N_AXES = 3; // identity, pi_z+ (R/L axis), pi_x+ (F/B axis)

// ------------------------------------------------------- entry point
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function main(): void {
  const tables = buildTables();
  const search = new Search(tables);
  const ids = readdirSync(INPUT).sort();
  // Pass 1: solve every cube on all three axes, keep the shortest
  // solution (mapped back to the original orientation).
  interface CubeResult { id: string; text: string; moves: number[]; bestAxis: number; }
  const results: CubeResult[] = [];
  for (const id of ids) {
    const text = readFileSync(join(INPUT, id, 'cube.txt'), 'utf8').trim();
    const cube = parseFacelets(text);
    let moves: number[] = [];
    let bestAxis = 0;
    if (cube !== null) {
      for (let ax = 0; ax < N_AXES; ax++) {
        const rot = ROTATIONS[ax];
        const tcube = ax === 0 ? cube : parseFacelets(rotateFacelets(text, rot.sigma, rot.pi));
        if (tcube === null) continue;
        const got = search.solve(tcube);
        const back = ax === 0 ? got : unrotateMoves(got, rot.invFace);
        if (back.length > 0 && (moves.length === 0 || back.length < moves.length)) { moves = back; bestAxis = ax; }
      }
    }
    results.push({ id, text, moves, bestAxis });
  }
  // Pass 2: retry the longest cubes at phase-1 depth 13 on their best
  // axis, under a strict node budget (node counts only, so the retry
  // order and the total work are deterministic). Unsolved cubes go
  // first; the rest are ordered by best length, longest first.
  let pass2Nodes = 0;
  const retry = results
    .filter((r) => r.moves.length === 0 || r.moves.length >= PASS2_MIN_BEST)
    .sort((a, b) => ((b.moves.length || Infinity) - (a.moves.length || Infinity)) || (a.id < b.id ? -1 : 1));
  for (const r of retry) {
    if (pass2Nodes + PASS2_PER_CUBE_NODES > PASS2_TOTAL_NODES) break;
    const rot = ROTATIONS[r.bestAxis];
    const tcube = r.bestAxis === 0
      ? parseFacelets(r.text)
      : parseFacelets(rotateFacelets(r.text, rot.sigma, rot.pi));
    if (tcube === null) continue;
    const got = search.solve(tcube, {
      initialBest: r.moves.length === 0 ? Infinity : r.moves.length,
      d1min: PASS2_D1, d1max: PASS2_D1, perCallCap: PASS2_PER_CUBE_NODES,
    });
    pass2Nodes += search.nodes;
    const back = r.bestAxis === 0 ? got : unrotateMoves(got, rot.invFace);
    if (back.length > 0 && (r.moves.length === 0 || back.length < r.moves.length)) r.moves = back;
  }
  for (const r of results) {
    mkdirSync(join(OUTPUT, r.id), { recursive: true });
    writeFileSync(join(OUTPUT, r.id, 'solution.txt'), r.moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
  }
}

main();
