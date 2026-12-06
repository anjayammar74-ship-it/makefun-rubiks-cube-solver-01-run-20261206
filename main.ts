// main.ts — Rubik's Cube solver for the make.fun bounty
// "Build the best Rubik's Cube solver, 6 December 2026"
// https://make.fun/bounty/rubiks-cube-solver-01-run-20261206
//
// From-scratch Kociemba two-phase solver (IDA* + pruning tables), written from
// the author's knowledge of the published algorithm. No dependencies, no
// network, Node.js standard library only. All move tables and pruning tables
// are generated at runtime by BFS, so nothing large is shipped and the repo
// stays far under the 1 MiB limit.
//
// Determinism: the search is budgeted by NODE COUNT only — never by wall
// clock and never by Math.random() — so two runs write identical bytes.
//
// The file is plain JavaScript inside a .ts file (erasable syntax only), so
// Node 22 runs it directly with `node main.ts`.
//
// Usage:
//   node main.ts                          dir mode: read instances from
//                                         /input/<id>/cube.txt (or
//                                         $MAKEFUN_INPUT_DIR, else ./input),
//                                         write /output/<id>/answer.txt
//                                         (plus solution.txt, same content)
//   node main.ts <54-char facelet string> single-cube mode: print the
//                                         solution move string to stdout
//
// Facelet order (Kociemba): U1..U9 R1..R9 F1..F9 D1..D9 L1..L9 B1..B9.
// A solved cube is "UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB".

const fs = require("node:fs");
const path = require("node:path");

// ---------------------------------------------------------------------------
// Constants: moves, faces
// ---------------------------------------------------------------------------

// Move index = face * 3 + variant (0 = clockwise, 1 = half turn, 2 = counter).
// Faces: 0=U 1=R 2=F 3=D 4=L 5=B.
const MOVE_NAMES = [
  "U", "U2", "U'", "R", "R2", "R'", "F", "F2", "F'",
  "D", "D2", "D'", "L", "L2", "L'", "B", "B2", "B'",
];
const FACE_OF_MOVE = new Int8Array(18);
for (let m = 0; m < 18; m++) FACE_OF_MOVE[m] = (m / 3) | 0;
// Opposite face: U<->D, R<->L, F<->B.
const OPPOSITE_FACE = [3, 4, 5, 0, 1, 2];
// Phase-2 moves: quarter turns of U/D and half turns of R/L/F/B.
const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];
const ALL_MOVES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];

// ---------------------------------------------------------------------------
// Cubie model. Corners: 0=URF 1=UFL 2=ULB 3=UBR 4=DFR 5=DLF 6=DBL 7=DRB.
// Edges: 0=UR 1=UF 2=UL 3=UB 4=DR 5=DF 6=DL 7=DB 8=FR 9=FL 10=BL 11=BR.
// cp[i] = cubie at position i; co[i] = its twist (0..2).
// ep[i] = edge at position i; eo[i] = its flip (0..1).
// A move table M means: the cubie now at position i came from M.cp[i],
// with orientation shift M.co[i] (and likewise for edges).
// ---------------------------------------------------------------------------

// Base moves (clockwise as seen looking at the face), Kociemba's tables.
const BASE_CP = [
  [3, 0, 1, 2, 4, 5, 6, 7], // U
  [4, 1, 2, 0, 7, 5, 6, 3], // R
  [1, 5, 2, 3, 0, 4, 6, 7], // F
  [0, 1, 2, 3, 5, 6, 7, 4], // D
  [0, 2, 6, 3, 4, 1, 5, 7], // L
  [0, 1, 3, 7, 4, 5, 2, 6], // B
];
const BASE_CO = [
  [0, 0, 0, 0, 0, 0, 0, 0], // U
  [2, 0, 0, 1, 1, 0, 0, 2], // R
  [1, 2, 0, 0, 2, 1, 0, 0], // F
  [0, 0, 0, 0, 0, 0, 0, 0], // D
  [0, 1, 2, 0, 0, 2, 1, 0], // L
  [0, 0, 1, 2, 0, 0, 2, 1], // B
];
const BASE_EP = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], // U
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], // R
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], // F
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], // D
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], // L
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], // B
];
const BASE_EO = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // U
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // R
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0], // F
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // D
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // L
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1], // B
];

// Compose two moves: apply A first, then B.
function composeMove(A, B) {
  const cp = new Array(8), co = new Array(8);
  const ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const s = B.cp[i];
    cp[i] = A.cp[s];
    co[i] = (A.co[s] + B.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const s = B.ep[i];
    ep[i] = A.ep[s];
    eo[i] = (A.eo[s] + B.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

// All 18 moves.
const MOVES = [];
for (let f = 0; f < 6; f++) {
  const base = { cp: BASE_CP[f], co: BASE_CO[f], ep: BASE_EP[f], eo: BASE_EO[f] };
  const dbl = composeMove(base, base);
  MOVES.push(base);
  MOVES.push(dbl);
  MOVES.push(composeMove(dbl, base));
}

// Apply move m to a cubie cube. Returns fresh arrays.
function applyMove(cp, co, ep, eo, m) {
  const M = MOVES[m];
  const ncp = new Array(8), nco = new Array(8);
  const nep = new Array(12), neo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const s = M.cp[i];
    ncp[i] = cp[s];
    nco[i] = (co[s] + M.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const s = M.ep[i];
    nep[i] = ep[s];
    neo[i] = (eo[s] + M.eo[i]) % 2;
  }
  return { cp: ncp, co: nco, ep: nep, eo: neo };
}

// Apply a list of moves to a cubie cube.
function applyMoves(cp, co, ep, eo, moves) {
  let c = { cp: cp.slice(), co: co.slice(), ep: ep.slice(), eo: eo.slice() };
  for (const m of moves) c = applyMove(c.cp, c.co, c.ep, c.eo, m);
  return c;
}

// ---------------------------------------------------------------------------
// Facelet <-> cubie conversion (Kociemba's net).
// Facelet indices: U 0..8, R 9..17, F 18..26, D 27..35, L 36..44, B 45..53.
// Within a face, reading order; the top row of U is the B edge, of D the F
// edge, of B the U edge with R on its left, etc. (see CORNER_FACELET).
// ---------------------------------------------------------------------------

const CORNER_FACELET = [
  [8, 9, 20], // URF: U9 R1 F3
  [6, 18, 38], // UFL: U7 F1 L3
  [0, 36, 47], // ULB: U1 L1 B3
  [2, 45, 11], // UBR: U3 B1 R3
  [29, 26, 15], // DFR: D3 F9 R7
  [27, 44, 24], // DLF: D1 L9 F7
  [33, 53, 42], // DBL: D7 B9 L7
  [35, 17, 51], // DRB: D9 R9 B7
];
const EDGE_FACELET = [
  [5, 10], // UR: U6 R2
  [7, 19], // UF: U8 F2
  [3, 37], // UL: U4 L2
  [1, 46], // UB: U2 B2
  [32, 16], // DR: D6 R8
  [28, 25], // DF: D2 F8 (D row 1 is the F side)
  [30, 43], // DL: D4 L8
  [34, 52], // DB: D8 B8 (D row 3 is the B side)
  [23, 12], // FR: F6 R4
  [21, 41], // FL: F4 L6
  [50, 39], // BL: B6 L4
  [48, 14], // BR: B4 R6
];
const CORNER_FACES = [
  ["U", "R", "F"], ["U", "F", "L"], ["U", "L", "B"], ["U", "B", "R"],
  ["D", "F", "R"], ["D", "L", "F"], ["D", "B", "L"], ["D", "R", "B"],
];
const EDGE_FACES = [
  ["U", "R"], ["U", "F"], ["U", "L"], ["U", "B"],
  ["D", "R"], ["D", "F"], ["D", "L"], ["D", "B"],
  ["F", "R"], ["F", "L"], ["B", "L"], ["B", "R"],
];

function buildFaceMap(faces) {
  const map = Object.create(null);
  for (let i = 0; i < faces.length; i++) {
    map[faces[i].slice().sort().join("")] = i;
  }
  return map;
}
const CORNER_MAP = buildFaceMap(CORNER_FACES);
const EDGE_MAP = buildFaceMap(EDGE_FACES);

// Parse a 54-letter facelet string into a cubie cube.
function faceletsToCubie(s) {
  const cp = new Array(8), co = new Array(8);
  const ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const f = CORNER_FACELET[i];
    const c0 = s[f[0]], c1 = s[f[1]], c2 = s[f[2]];
    let ori = 2;
    if (c0 === "U" || c0 === "D") ori = 0;
    else if (c1 === "U" || c1 === "D") ori = 1;
    co[i] = ori;
    cp[i] = CORNER_MAP[[c0, c1, c2].sort().join("")];
  }
  for (let i = 0; i < 12; i++) {
    const f = EDGE_FACELET[i];
    const c0 = s[f[0]], c1 = s[f[1]];
    ep[i] = EDGE_MAP[[c0, c1].sort().join("")];
    // Orientation is a property of the CUBIE, not the position: a UD cubie
    // is oriented iff its U/D sticker sits in slot 0; a slice cubie iff its
    // F/B sticker sits in slot 0.
    if (ep[i] < 8) eo[i] = c0 === "U" || c0 === "D" ? 0 : 1;
    else eo[i] = c0 === "F" || c0 === "B" ? 0 : 1;
  }
  return { cp, co, ep, eo };
}

// Render a cubie cube back to a 54-letter facelet string.
function cubieToFacelets(cp, co, ep, eo) {
  const out = new Array(54);
  // Centres never move under face turns.
  out[4] = "U";
  out[13] = "R";
  out[22] = "F";
  out[31] = "D";
  out[40] = "L";
  out[49] = "B";
  for (let i = 0; i < 8; i++) {
    const cf = CORNER_FACELET[i];
    const faces = CORNER_FACES[cp[i]];
    for (let k = 0; k < 3; k++) out[cf[k]] = faces[(k - co[i] + 3) % 3];
  }
  for (let i = 0; i < 12; i++) {
    const ef = EDGE_FACELET[i];
    const faces = EDGE_FACES[ep[i]];
    for (let k = 0; k < 2; k++) out[ef[k]] = faces[(k - eo[i] + 2) % 2];
  }
  return out.join("");
}

const SOLVED_FACELETS =
  "UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB";

function isSolvedCubie(cp, co, ep, eo) {
  for (let i = 0; i < 8; i++) if (cp[i] !== i || co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (ep[i] !== i || eo[i] !== 0) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Coordinates and their move tables.
// Phase 1: twist (0..2186), flip (0..2047), slice (0..494).
// Phase 2: corner perm (0..40319), UD-edge perm (0..40319), slice perm (0..23).
// ---------------------------------------------------------------------------

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
// Binomial coefficients C[n][k] for n <= 12 (Pascal).
const BINOM = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push(new Array(13).fill(0));
  BINOM[n][0] = 1;
  for (let k = 1; k <= n; k++) BINOM[n][k] = BINOM[n - 1][k - 1] + BINOM[n - 1][k];
}
function Cnk(n, k) {
  if (k < 0 || k > n || n < 0) return 0;
  return BINOM[n][k];
}

// Corner twist: co[0..6] as a base-3 number (co[0] most significant).
function twistEncode(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function twistDecode(t) {
  const co = new Array(8);
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = t % 3;
    sum += co[i];
    t = (t / 3) | 0;
  }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}

// Edge flip: eo[0..10] as a base-2 number (eo[0] most significant).
function flipEncode(eo) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}
function flipDecode(f) {
  const eo = new Array(12);
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = f % 2;
    sum += eo[i];
    f = (f / 2) | 0;
  }
  eo[11] = sum % 2;
  return eo;
}

// Slice: positions of the four middle-slice edges (FR,FL,BL,BR = edges 8..11)
// among the 12 edge slots, as a combinadic index 0..494. The ranking is
// complemented so the solved arrangement (slice edges at slots 8..11)
// has index 0, which the pruning BFS needs as its root.
function sliceEncode(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return 494 - (Cnk(pos[0], 1) + Cnk(pos[1], 2) + Cnk(pos[2], 3) + Cnk(pos[3], 4));
}
function sliceDecode(idx) {
  // Returns an edge permutation with slice edges (8..11) placed per idx
  // and the UD edges (0..7) in the remaining slots in order.
  const p = [0, 0, 0, 0];
  let rem = 494 - idx;
  for (let k = 3; k >= 0; k--) {
    let pp = k;
    while (pp < 11 && Cnk(pp + 1, k + 1) <= rem) pp++;
    p[k] = pp;
    rem -= Cnk(pp, k + 1);
  }
  const ep = new Array(12);
  const isSlice = new Array(12).fill(false);
  for (let k = 0; k < 4; k++) isSlice[p[k]] = true;
  let ud = 0, sl = 8;
  for (let i = 0; i < 12; i++) {
    if (isSlice[i]) ep[i] = sl++;
    else ep[i] = ud++;
  }
  return ep;
}

// Permutation <-> factorial number system index.
function permToIndex(p) {
  const n = p.length;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function indexToPerm(idx, n) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const p = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    p[i] = avail[q];
    avail.splice(q, 1);
    idx -= q * f;
  }
  return p;
}

// Move tables (built at startup). Layout: table[coord * 18 + move].
let TWIST_MOVE, FLIP_MOVE, SLICE_MOVE;
let CP_MOVE, EPUD_MOVE, SLICEPERM_MOVE;

function buildMoveTables() {
  TWIST_MOVE = new Uint16Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    const co = twistDecode(t);
    const cp = [0, 1, 2, 3, 4, 5, 6, 7];
    const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    const eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let m = 0; m < 18; m++) {
      const r = applyMove(cp, co, ep, eo, m);
      TWIST_MOVE[t * 18 + m] = twistEncode(r.co);
    }
  }

  FLIP_MOVE = new Uint16Array(2048 * 18);
  for (let f = 0; f < 2048; f++) {
    const eo = flipDecode(f);
    const cp = [0, 1, 2, 3, 4, 5, 6, 7];
    const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    const co = [0, 0, 0, 0, 0, 0, 0, 0];
    for (let m = 0; m < 18; m++) {
      const r = applyMove(cp, co, ep, eo, m);
      FLIP_MOVE[f * 18 + m] = flipEncode(r.eo);
    }
  }

  SLICE_MOVE = new Uint16Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    const ep = sliceDecode(s);
    const cp = [0, 1, 2, 3, 4, 5, 6, 7];
    const co = [0, 0, 0, 0, 0, 0, 0, 0];
    const eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let m = 0; m < 18; m++) {
      const r = applyMove(cp, co, ep, eo, m);
      SLICE_MOVE[s * 18 + m] = sliceEncode(r.ep);
    }
  }

  CP_MOVE = new Uint16Array(40320 * 18);
  for (let p = 0; p < 40320; p++) {
    const cp = indexToPerm(p, 8);
    const co = [0, 0, 0, 0, 0, 0, 0, 0];
    const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    const eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let m = 0; m < 18; m++) {
      const r = applyMove(cp, co, ep, eo, m);
      CP_MOVE[p * 18 + m] = permToIndex(r.cp);
    }
  }

  // UD-edge and slice permutations are only well defined for phase-2 moves
  // (other moves mix slice edges into UD slots). Columns for non-phase-2
  // moves are left 0 and never read.
  EPUD_MOVE = new Uint16Array(40320 * 18);
  for (let p = 0; p < 40320; p++) {
    const ud = indexToPerm(p, 8);
    const ep = ud.concat([8, 9, 10, 11]);
    const cp = [0, 1, 2, 3, 4, 5, 6, 7];
    const co = [0, 0, 0, 0, 0, 0, 0, 0];
    const eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (const m of PHASE2_MOVES) {
      const r = applyMove(cp, co, ep, eo, m);
      EPUD_MOVE[p * 18 + m] = permToIndex(r.ep.slice(0, 8));
    }
  }

  SLICEPERM_MOVE = new Uint16Array(24 * 18);
  for (let p = 0; p < 24; p++) {
    const sl = indexToPerm(p, 4).map((v) => v + 8);
    const ep = [0, 1, 2, 3, 4, 5, 6, 7].concat(sl);
    const cp = [0, 1, 2, 3, 4, 5, 6, 7];
    const co = [0, 0, 0, 0, 0, 0, 0, 0];
    const eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (const m of PHASE2_MOVES) {
      const r = applyMove(cp, co, ep, eo, m);
      SLICEPERM_MOVE[p * 18 + m] = permToIndex(r.ep.slice(8).map((v) => v - 8));
    }
  }
}

// ---------------------------------------------------------------------------
// Pruning tables (BFS at startup). Int8 depth, -1 = unvisited.
//   FLIP_SLICE_PRUN  [slice * 2048 + flip]         phase 1
//   TWIST_SLICE_PRUN [slice * 2187 + twist]        phase 1
//   CP_SLICE_PRUN    [slicePerm * 40320 + cp]      phase 2
//   EP_SLICE_PRUN    [slicePerm * 40320 + epUD]    phase 2
// ---------------------------------------------------------------------------

let FLIP_SLICE_PRUN, TWIST_SLICE_PRUN, CP_SLICE_PRUN, EP_SLICE_PRUN;

// Generic BFS over a pair of coordinates. State index = a * nB + b.
// moveA/moveB are coordinate move tables (layout [coord * 18 + move]).
function bfsPrune(table, nA, nB, moveA, moveB, moves, queue) {
  table[0] = 0;
  queue[0] = 0;
  let head = 0, tail = 1;
  while (head < tail) {
    const idx = queue[head++];
    const d = table[idx];
    const a = (idx / nB) | 0;
    const b = idx - a * nB;
    const baseA = a * 18, baseB = b * 18;
    for (let k = 0; k < moves.length; k++) {
      const m = moves[k];
      const nidx = moveA[baseA + m] * nB + moveB[baseB + m];
      if (table[nidx] < 0) {
        table[nidx] = d + 1;
        queue[tail++] = nidx;
      }
    }
  }
}

function buildPruneTables() {
  const queue = new Int32Array(495 * 2187); // largest table size
  FLIP_SLICE_PRUN = new Int8Array(495 * 2048).fill(-1);
  bfsPrune(FLIP_SLICE_PRUN, 495, 2048, SLICE_MOVE, FLIP_MOVE, ALL_MOVES, queue);
  TWIST_SLICE_PRUN = new Int8Array(495 * 2187).fill(-1);
  bfsPrune(TWIST_SLICE_PRUN, 495, 2187, SLICE_MOVE, TWIST_MOVE, ALL_MOVES, queue);
  CP_SLICE_PRUN = new Int8Array(24 * 40320).fill(-1);
  bfsPrune(CP_SLICE_PRUN, 24, 40320, SLICEPERM_MOVE, CP_MOVE, PHASE2_MOVES, queue);
  EP_SLICE_PRUN = new Int8Array(24 * 40320).fill(-1);
  bfsPrune(EP_SLICE_PRUN, 24, 40320, SLICEPERM_MOVE, EPUD_MOVE, PHASE2_MOVES, queue);
}

// ---------------------------------------------------------------------------
// Search. Budgets are node counts only (deterministic).
// Sentinels (thrown, never returned as values):
//   BUDGET       whole-cube node budget exhausted
//   AXIS_BUDGET  per-axis node cap exhausted
//   CALL_BUDGET  per-phase-2-call node cap exhausted
//   STOP_ENUM    enough phase-1 solutions examined at this depth
// ---------------------------------------------------------------------------

const BUDGET = { name: "BUDGET" };
const AXIS_BUDGET = { name: "AXIS_BUDGET" };
const CALL_BUDGET = { name: "CALL_BUDGET" };
const STOP_ENUM = { name: "STOP_ENUM" };

function envInt(name, def) {
  const v = process.env[name];
  if (v === undefined) return def;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

// Tunables. Defaults are what the graded run uses; env vars exist only so
// local benchmarking can sweep them. The graded run sets no env vars, so
// its output is deterministic.
const NODE_BUDGET_PER_CUBE = envInt("SOLVER_NODE_BUDGET", 100000000);
const G1_CAP = envInt("SOLVER_G1_CAP", 2000);
const P2_CALL_CAP = envInt("SOLVER_P2_CALL_CAP", 1000000);
const STOP_LEN = envInt("SOLVER_STOP_LEN", 18);
const MAX_TOTAL = 24; // absolute cap on solution length in the normal pass
const MAXD1 = envInt("SOLVER_MAXD1", 12); // deepest phase-1 depth tried

// Phase-2 IDA* over one G1 state. Returns { len, moves } (minimal length
// <= maxLen) or null. Throws CALL_BUDGET if this call alone exceeds its
// node cap; throws BUDGET / AXIS_BUDGET if a shared budget is exhausted.
function phase2DFS(cp, ep, sp, depth, limit, lastFace, b, stack, sol) {
  b.n++;
  if (b.n > b.limit) throw BUDGET;
  if (b.n > b.axisCap) throw AXIS_BUDGET;
  if (b.n - b.callStart > b.callCap) throw CALL_BUDGET;
  const h1 = CP_SLICE_PRUN[sp * 40320 + cp];
  const h2 = EP_SLICE_PRUN[sp * 40320 + ep];
  if (depth + (h1 > h2 ? h1 : h2) > limit) return false;
  if (cp === 0 && ep === 0 && sp === 0) {
    sol.depth = depth;
    return true;
  }
  if (depth === limit) return false;
  for (let k = 0; k < PHASE2_MOVES.length; k++) {
    const m = PHASE2_MOVES[k];
    const f = FACE_OF_MOVE[m];
    if (f === lastFace) continue;
    // Opposite faces commute: only allow them in canonical order
    // (U before D, R before L, F before B) to avoid duplicate states.
    if (lastFace >= 0 && OPPOSITE_FACE[f] === lastFace && f < lastFace) continue;
    stack[depth] = m;
    if (
      phase2DFS(
        CP_MOVE[cp * 18 + m],
        EPUD_MOVE[ep * 18 + m],
        SLICEPERM_MOVE[sp * 18 + m],
        depth + 1,
        limit,
        f,
        b,
        stack,
        sol
      )
    ) {
      return true;
    }
  }
  return false;
}

function phase2Solve(cp, ep, sp, maxLen, b, callCap) {
  const lb = Math.max(CP_SLICE_PRUN[sp * 40320 + cp], EP_SLICE_PRUN[sp * 40320 + ep]);
  if (lb > maxLen) return null;
  const savedStart = b.callStart;
  const savedCap = b.callCap;
  b.callStart = b.n;
  b.callCap = callCap;
  try {
    for (let d = lb; d <= maxLen; d++) {
      const stack = new Array(d);
      const sol = { depth: -1 };
      if (phase2DFS(cp, ep, sp, 0, d, -1, b, stack, sol)) {
        return { len: sol.depth, moves: stack.slice(0, sol.depth) };
      }
    }
    return null;
  } finally {
    b.callStart = savedStart;
    b.callCap = savedCap;
  }
}

// Enumerate phase-1 paths of exactly depth d1; call onG1(moves) for each
// path that lands in the G1 subgroup (all oriented, slice edges in slice).
function phase1Enumerate(tw, fl, sl, d1, b, moveOrder, onG1) {
  const stack = new Array(d1);
  function rec(tw, fl, sl, depth, lastFace) {
    b.n++;
    if (b.n > b.limit) throw BUDGET;
    if (b.n > b.axisCap) throw AXIS_BUDGET;
    if (depth === d1) {
      if (tw === 0 && fl === 0 && sl === 0) onG1(stack.slice());
      return;
    }
    const h1 = FLIP_SLICE_PRUN[sl * 2048 + fl];
    const h2 = TWIST_SLICE_PRUN[sl * 2187 + tw];
    if (depth + (h1 > h2 ? h1 : h2) > d1) return;
    for (let k = 0; k < moveOrder.length; k++) {
      const m = moveOrder[k];
      const f = FACE_OF_MOVE[m];
      if (f === lastFace) continue;
      if (lastFace >= 0 && OPPOSITE_FACE[f] === lastFace && f < lastFace) continue;
      stack[depth] = m;
      rec(
        TWIST_MOVE[tw * 18 + m],
        FLIP_MOVE[fl * 18 + m],
        SLICE_MOVE[sl * 18 + m],
        depth + 1,
        f
      );
    }
  }
  rec(tw, fl, sl, 0, -1);
}

// Solve one (possibly rotated) cube. `best` is { len, moves } and is updated
// in place whenever a strictly shorter solution is found. Only solutions
// shorter than best.len are searched for, so seeding best with an incumbent
// focuses the search on improvements.
function solveAxis(cubie, best, b, moveOrder, maxD1, maxTotal) {
  const tw0 = twistEncode(cubie.co);
  const fl0 = flipEncode(cubie.eo);
  const sl0 = sliceEncode(cubie.ep);
  const lb1 = Math.max(FLIP_SLICE_PRUN[sl0 * 2048 + fl0], TWIST_SLICE_PRUN[sl0 * 2187 + tw0]);
  for (let d1 = lb1; d1 <= maxD1; d1++) {
    if (best.len !== Infinity && d1 >= best.len) break;
    let g1Count = 0;
    try {
      phase1Enumerate(tw0, fl0, sl0, d1, b, moveOrder, (moves1) => {
        g1Count++;
        if (g1Count > G1_CAP) throw STOP_ENUM;
        // Reconstruct the G1 cubie from the phase-1 move list.
        const g = applyMoves(cubie.cp, cubie.co, cubie.ep, cubie.eo, moves1);
        const cp = permToIndex(g.cp);
        const ep = permToIndex(g.ep.slice(0, 8));
        const sp = permToIndex(g.ep.slice(8).map((v) => v - 8));
        const lb2 = Math.max(CP_SLICE_PRUN[sp * 40320 + cp], EP_SLICE_PRUN[sp * 40320 + ep]);
        const maxLen2 = best.len === Infinity ? maxTotal - d1 : best.len - 1 - d1;
        if (lb2 > maxLen2) return;
        let p2 = null;
        try {
          p2 = phase2Solve(cp, ep, sp, maxLen2, b, P2_CALL_CAP);
        } catch (e) {
          if (e === CALL_BUDGET) return; // this G1 state is too expensive; try the next
          throw e;
        }
        if (p2) {
          const total = d1 + p2.len;
          if (total < best.len) {
            best.len = total;
            best.moves = moves1.concat(p2.moves);
          }
        }
      });
    } catch (e) {
      if (e === STOP_ENUM) continue; // enough states at this depth; try deeper
      throw e;
    }
  }
}

// ---------------------------------------------------------------------------
// Whole-cube rotations (multi-axis search). A rotation is a proper rotation
// of the cube in space, computed from 3D coordinates so no hand-derived
// 54-permutation is needed. Solving the rotated cube and mapping the moves
// back gives a solution of the original cube from a different axis.
// ---------------------------------------------------------------------------

const FACE_NORMALS = [
  [0, 1, 0], // U
  [1, 0, 0], // R
  [0, 0, 1], // F
  [0, -1, 0], // D
  [-1, 0, 0], // L
  [0, 0, -1], // B
];

// (normal, position) of facelet i, in x=R, y=U, z=F coordinates.
function faceletCoord(i) {
  let face, j;
  if (i < 9) { face = 0; j = i; }
  else if (i < 18) { face = 1; j = i - 9; }
  else if (i < 27) { face = 2; j = i - 18; }
  else if (i < 36) { face = 3; j = i - 27; }
  else if (i < 45) { face = 4; j = i - 36; }
  else { face = 5; j = i - 45; }
  const r = (j / 3) | 0, c = j % 3;
  let p;
  if (face === 0) p = [c - 1, 1, r - 1];
  else if (face === 1) p = [1, 1 - r, 1 - c];
  else if (face === 2) p = [-1 + c, 1 - r, 1];
  else if (face === 3) p = [-1 + c, -1, 1 - r];
  else if (face === 4) p = [-1, 1 - r, -1 + c];
  else p = [1 - c, 1 - r, -1];
  return { n: FACE_NORMALS[face], p };
}

const ROTATIONS = [
  (v) => [v[0], v[1], v[2]], // identity: U stays U
  (v) => [v[1], -v[0], v[2]], // U -> R (clockwise seen from F)
  (v) => [v[0], -v[2], v[1]], // U -> F (counter-clockwise seen from R)
];

let FACELET_PERM = []; // per axis: old facelet index -> new facelet index
let FACE_PERM = []; // per axis: old face -> new face
let INV_FACE_PERM = []; // per axis: new face -> old face

function buildRotations() {
  const keyToIndex = new Map();
  for (let i = 0; i < 54; i++) {
    const c = faceletCoord(i);
    keyToIndex.set(c.n.join(",") + "|" + c.p.join(","), i);
  }
  for (let a = 0; a < ROTATIONS.length; a++) {
    const rot = ROTATIONS[a];
    const perm = new Array(54);
    for (let i = 0; i < 54; i++) {
      const c = faceletCoord(i);
      const n2 = rot(c.n);
      const p2 = rot(c.p);
      perm[i] = keyToIndex.get(n2.join(",") + "|" + p2.join(","));
    }
    FACELET_PERM.push(perm);
    const fp = new Array(6);
    const inv = new Array(6);
    for (let f = 0; f < 6; f++) {
      const n2 = rot(FACE_NORMALS[f]);
      for (let g = 0; g < 6; g++) {
        if (
          FACE_NORMALS[g][0] === n2[0] &&
          FACE_NORMALS[g][1] === n2[1] &&
          FACE_NORMALS[g][2] === n2[2]
        ) {
          fp[f] = g;
          inv[g] = f;
        }
      }
    }
    FACE_PERM.push(fp);
    INV_FACE_PERM.push(inv);
  }
}

// The sticker at facelet i moves to facelet perm[i].
function rotateFacelets(s, axis) {
  const perm = FACELET_PERM[axis];
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[perm[i]] = s[i];
  return out.join("");
}

// Remap a move list through a face permutation: a move on face f becomes a
// move on face perm[f], same variant. (Proper rotations preserve the
// clockwise sense, so the suffix is unchanged.)
function remapMoves(moves, perm) {
  return moves.map((m) => perm[FACE_OF_MOVE[m]] * 3 + (m % 3));
}

// ---------------------------------------------------------------------------
// Solve one cube: try up to 3 axes, each with a share of the node budget,
// keeping the shortest solution found. Deterministic: node counts only.
// ---------------------------------------------------------------------------

function solveOne(facelets, nodeBudget) {
  const b = { n: 0, limit: nodeBudget, axisCap: Infinity, callStart: 0, callCap: Infinity };
  const globalBest = { len: Infinity, moves: null };
  // Two phase-1 move orders (forward and reversed): the DFS finds different
  // G1 states first under each, and the best solution usually comes from a
  // mix. Runs are seeded with the incumbent, so later runs only look for
  // strictly shorter solutions.
  const orders = [ALL_MOVES, [...ALL_MOVES].reverse()];
  const runs = [];
  for (const order of orders) {
    for (let axis = 0; axis < 3; axis++) runs.push({ order, axis });
  }
  const perRun = Math.max(1, Math.floor(nodeBudget / runs.length));
  for (const run of runs) {
    if (globalBest.len <= STOP_LEN) break;
    if (b.n >= b.limit) break;
    const rotated = rotateFacelets(facelets, run.axis);
    const cubie = faceletsToCubie(rotated);
    // Seed this run with the incumbent, mapped into the rotated frame.
    const axisBest = { len: Infinity, moves: null };
    if (globalBest.moves) {
      axisBest.len = globalBest.len;
      axisBest.moves = remapMoves(globalBest.moves, FACE_PERM[run.axis]);
    }
    b.axisCap = b.n + perRun;
    b.callStart = 0;
    b.callCap = Infinity;
    try {
      solveAxis(cubie, axisBest, b, run.order, MAXD1, MAX_TOTAL);
    } catch (e) {
      if (e !== AXIS_BUDGET && e !== BUDGET) throw e;
      if (e === BUDGET) break;
    }
    if (axisBest.moves && axisBest.len < globalBest.len) {
      globalBest.len = axisBest.len;
      globalBest.moves = remapMoves(axisBest.moves, INV_FACE_PERM[run.axis]);
    }
  }
  // Fallback (should essentially never trigger): deeper phase 1, longer
  // total cap, fresh budget, single axis.
  if (!globalBest.moves) {
    const b2 = { n: 0, limit: nodeBudget, axisCap: Infinity, callStart: 0, callCap: Infinity };
    const cubie = faceletsToCubie(facelets);
    const fb = { len: Infinity, moves: null };
    try {
      solveAxis(cubie, fb, b2, ALL_MOVES, 15, 30);
    } catch (e) {
      if (e !== AXIS_BUDGET && e !== BUDGET) throw e;
    }
    if (fb.moves) {
      globalBest.len = fb.len;
      globalBest.moves = fb.moves;
    }
    globalBest.nodes = b.n + b2.n;
  } else {
    globalBest.nodes = b.n;
  }
  return globalBest;
}

// ---------------------------------------------------------------------------
// Tables + I/O
// ---------------------------------------------------------------------------

let TABLES_READY = false;
function initTables() {
  if (TABLES_READY) return;
  buildMoveTables();
  buildPruneTables();
  buildRotations();
  TABLES_READY = true;
}

function discoverInstances(inputDir) {
  const instances = [];
  if (!fs.existsSync(inputDir)) return instances;
  const entries = fs.readdirSync(inputDir, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const cubePath = path.join(inputDir, e.name, "cube.txt");
    if (fs.existsSync(cubePath)) instances.push({ id: e.name, cubePath });
  }
  if (instances.length === 0) {
    const direct = path.join(inputDir, "cube.txt");
    if (fs.existsSync(direct)) instances.push({ id: "cube", cubePath: direct });
  }
  instances.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return instances;
}

function solveToString(facelets) {
  const sol = solveOne(facelets, NODE_BUDGET_PER_CUBE);
  return sol.moves ? sol.moves.map((m) => MOVE_NAMES[m]).join(" ") : "";
}

function main() {
  const args = process.argv.slice(2);

  // Single-cube mode: a 54-letter facelet string on the command line.
  if (args.length >= 1 && /^[URFDLB]{54}$/.test(args[0])) {
    initTables();
    process.stdout.write(solveToString(args[0]) + "\n");
    return;
  }

  // Single file mode: path to one cube.txt.
  if (args.length >= 1 && args[0].endsWith(".txt") && fs.existsSync(args[0])) {
    initTables();
    const raw = fs.readFileSync(args[0], "utf8").replace(/\s+/g, "");
    if (!/^[URFDLB]{54}$/.test(raw)) {
      process.stderr.write(`invalid cube string in ${args[0]}\n`);
      process.exit(1);
    }
    process.stdout.write(solveToString(raw) + "\n");
    return;
  }

  // Directory mode.
  let inputDir = process.env.MAKEFUN_INPUT_DIR || null;
  let outputDir = process.env.MAKEFUN_OUTPUT_DIR || null;
  if (args.length >= 1 && fs.existsSync(args[0]) && fs.statSync(args[0]).isDirectory()) {
    inputDir = args[0];
  }
  if (!inputDir) inputDir = fs.existsSync("/input") ? "/input" : "./input";
  if (!outputDir) outputDir = inputDir === "/input" ? "/output" : "./output";

  const instances = discoverInstances(inputDir);
  if (instances.length === 0) {
    process.stderr.write(`no instances found in ${inputDir}\n`);
    process.exit(1);
  }
  initTables();
  for (const inst of instances) {
    const raw = fs.readFileSync(inst.cubePath, "utf8").replace(/\s+/g, "");
    let answer = "";
    if (/^[URFDLB]{54}$/.test(raw)) {
      answer = solveToString(raw);
      if (!answer) process.stderr.write(`warning: no solution for ${inst.id}\n`);
    } else {
      process.stderr.write(`warning: invalid cube.txt for ${inst.id}\n`);
    }
    const outDir = path.join(outputDir, inst.id);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "answer.txt"), answer + "\n");
    fs.writeFileSync(path.join(outDir, "solution.txt"), answer + "\n");
  }
}

// Only run as a program when executed directly (`node main.ts`).
// When required (e.g. by the test harness), expose the internals instead.
if (require.main === module) main();

module.exports = {
  MOVE_NAMES,
  MOVES,
  applyMove,
  faceletsToCubie,
  cubieToFacelets,
  SOLVED_FACELETS,
  isSolvedCubie,
  twistEncode,
  twistDecode,
  flipEncode,
  flipDecode,
  sliceEncode,
  sliceDecode,
  permToIndex,
  indexToPerm,
  buildMoveTables,
  buildPruneTables,
  buildRotations,
  initTables,
  solveOne,
  solveToString,
  rotateFacelets,
  remapMoves,
  FACELET_PERM,
  FACE_PERM,
  INV_FACE_PERM,
  __tables: function () {
    return {
      TWIST_MOVE,
      FLIP_MOVE,
      SLICE_MOVE,
      CP_MOVE,
      EPUD_MOVE,
      SLICEPERM_MOVE,
      FLIP_SLICE_PRUN,
      TWIST_SLICE_PRUN,
      CP_SLICE_PRUN,
      EP_SLICE_PRUN,
    };
  },
};
