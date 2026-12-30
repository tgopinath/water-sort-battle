// Colour Pour Challenge — shared puzzle engine.
// Pure functions, no DOM / Node APIs, so the exact same rules run on the
// authoritative server, in the browser, and in the bots.
// A board is an array of bottles; a bottle is an array of color ids, bottom -> top.

export const CAPACITY = 4;

export const COLORS = [
  { id: 0, name: 'Pink', hex: '#ff5fa2', sym: '♥' },
  { id: 1, name: 'Purple', hex: '#9b5de5', sym: '♦' },
  { id: 2, name: 'Blue', hex: '#3a86ff', sym: '●' },
  { id: 3, name: 'Green', hex: '#2ec27e', sym: '▲' },
  { id: 4, name: 'Yellow', hex: '#ffd23f', sym: '★' },
  { id: 5, name: 'Orange', hex: '#ff8c42', sym: '■' },
  { id: 6, name: 'Red', hex: '#ef233c', sym: '✚' },
  { id: 7, name: 'Cyan', hex: '#4cd7f6', sym: '◆' },
  { id: 8, name: 'Light green', hex: '#a7e663', sym: '✿' },
  { id: 9, name: 'Dark blue', hex: '#4249d6', sym: '☾' },
  { id: 10, name: 'Brown', hex: '#a86b45', sym: '▼' },
  { id: 11, name: 'Teal', hex: '#13a89e', sym: '⬢' },
  { id: 12, name: 'Lavender', hex: '#d4bcff', sym: '✦' },
  { id: 13, name: 'Silver', hex: '#c3cad6', sym: '○' },
  { id: 14, name: 'Magenta', hex: '#e03ad8', sym: '✱' },
  { id: 15, name: 'Olive', hex: '#c2b02a', sym: '◗' },
];

// Balancing targets. `minFrag` = minimum color boundaries required so advanced
// boards are never near-solved; `minSolve` = minimum solver length.
export const DIFFICULTIES = [
  { id: 'beginner',   name: 'Beginner',   colors: 3,  empty: 2, minFrag: 4,  minSolve: 4,  mult: 0.6 },
  { id: 'easy',       name: 'Easy',       colors: 4,  empty: 2, minFrag: 6,  minSolve: 6,  mult: 0.7 },
  { id: 'normal',     name: 'Normal',     colors: 5,  empty: 2, minFrag: 8,  minSolve: 9,  mult: 0.8 },
  { id: 'medium',     name: 'Medium',     colors: 6,  empty: 2, minFrag: 10, minSolve: 12, mult: 0.9 },
  { id: 'hard',       name: 'Hard',       colors: 7,  empty: 2, minFrag: 13, minSolve: 15, mult: 1.0 },
  { id: 'expert',     name: 'Expert',     colors: 8,  empty: 2, minFrag: 15, minSolve: 18, mult: 1.1 },
  { id: 'master',     name: 'Master',     colors: 10, empty: 2, minFrag: 20, minSolve: 24, mult: 1.2 },
  { id: 'insane',     name: 'Insane',     colors: 12, empty: 2, minFrag: 25, minSolve: 30, mult: 1.3 },
  { id: 'legendary',  name: 'Legendary',  colors: 14, empty: 2, minFrag: 30, minSolve: 36, mult: 1.4, mystery: true },
  { id: 'impossible', name: 'Impossible', colors: 16, empty: 2, minFrag: 35, minSolve: 42, mult: 1.5, mystery: true },
];
export const DIFF_BY_ID = Object.fromEntries(DIFFICULTIES.map((d, i) => [d.id, { ...d, index: i }]));

// ---------- seeded RNG ----------
export function hashSeed(str) {
  let h = 1779033703 ^ String(str).length;
  for (let i = 0; i < String(str).length; i++) {
    h = Math.imul(h ^ String(str).charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^= h >>> 16) >>> 0;
}
export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- rules ----------
export const cloneBoard = (b) => b.map((x) => x.slice());

export function topGroup(bottle) {
  const n = bottle.length;
  if (!n) return { color: -1, count: 0 };
  const c = bottle[n - 1];
  let k = 1;
  while (k < n && bottle[n - 1 - k] === c) k++;
  return { color: c, count: k };
}

export function isBottleComplete(bottle, cap = CAPACITY) {
  return bottle.length === cap && bottle.every((c) => c === bottle[0]);
}

/** Returns the number of units that would move, or 0 if the pour is illegal. */
export function pourAmount(board, from, to, cap = CAPACITY) {
  if (from === to) return 0;
  const src = board[from], dst = board[to];
  if (!src || !dst || !src.length) return 0;
  if (dst.length >= cap) return 0;
  const { color, count } = topGroup(src);
  if (dst.length && dst[dst.length - 1] !== color) return 0;
  return Math.min(count, cap - dst.length);
}
export const canPour = (board, from, to, cap = CAPACITY) => pourAmount(board, from, to, cap) > 0;

/** Immutable pour. Returns { board, amount, color } or null if illegal. */
export function applyPour(board, from, to, cap = CAPACITY) {
  const amount = pourAmount(board, from, to, cap);
  if (!amount) return null;
  const next = cloneBoard(board);
  const color = next[from][next[from].length - 1];
  for (let i = 0; i < amount; i++) next[to].push(next[from].pop());
  return { board: next, amount, color };
}

export function isSolved(board, cap = CAPACITY) {
  return board.every((b) => b.length === 0 || isBottleComplete(b, cap));
}

export function completedIndices(board, cap = CAPACITY) {
  const out = [];
  board.forEach((b, i) => { if (isBottleComplete(b, cap)) out.push(i); });
  return out;
}

export function colorCount(board) {
  return new Set(board.flat()).size;
}

/** Sortedness 0..100: for every color, the largest bottom-anchored run of it in any one bottle. */
export function progressPercent(board, cap = CAPACITY) {
  const total = board.reduce((s, b) => s + b.length, 0);
  if (!total) return 100;
  const best = new Map();
  for (const b of board) {
    if (!b.length) continue;
    const c = b[0];
    let k = 1;
    while (k < b.length && b[k] === c) k++;
    if ((best.get(c) || 0) < k) best.set(c, k);
  }
  let sum = 0;
  for (const v of best.values()) sum += v;
  // Only count a run as "sorted" when nothing of another color sits on it.
  let clean = 0;
  for (const b of board) if (b.length && b.every((x) => x === b[0])) clean += b.length;
  const score = (sum * 0.5 + clean * 0.5) / total;
  return isSolved(board, cap) ? 100 : Math.min(99, Math.round(score * 100));
}

/** Count of color boundaries inside bottles — a fragmentation metric. */
export function fragmentation(board) {
  let f = 0;
  for (const b of board) for (let i = 1; i < b.length; i++) if (b[i] !== b[i - 1]) f++;
  return f;
}

/** Validates a full move list against an initial board. */
export function replay(initial, moves, cap = CAPACITY) {
  let board = cloneBoard(initial);
  for (let i = 0; i < moves.length; i++) {
    const [f, t] = moves[i];
    const r = applyPour(board, f, t, cap);
    if (!r) return { ok: false, at: i, board };
    board = r.board;
  }
  return { ok: true, board, solved: isSolved(board, cap) };
}

// ---------- solver ----------
const keyOf = (board) => board.map((b) => b.join(',')).sort().join('|');

/**
 * Depth-first solver with canonical state hashing and symmetry pruning.
 * Returns an array of [from, to] moves, or null if unsolvable / node budget hit.
 */
export function solve(board, { cap = CAPACITY, maxNodes = 250000, info = null } = {}) {
  if (isSolved(board, cap)) return [];
  const seen = new Set();
  const path = [];
  let nodes = 0;
  let aborted = false;

  function candidates(b) {
    const out = [];
    let firstEmpty = -1;
    for (let i = 0; i < b.length; i++) if (!b[i].length) { firstEmpty = i; break; }
    for (let f = 0; f < b.length; f++) {
      const src = b[f];
      if (!src.length || isBottleComplete(src, cap)) continue;
      const g = topGroup(src);
      const uniform = g.count === src.length;
      for (let t = 0; t < b.length; t++) {
        if (t === f) continue;
        const dst = b[t];
        if (!dst.length) {
          if (uniform || t !== firstEmpty) continue; // pointless or symmetric
        }
        const amt = pourAmount(b, f, t, cap);
        if (!amt) continue;
        if (amt < g.count && dst.length) {
          // splitting a group onto another stack is rarely useful; keep but deprioritise
        }
        let score = 0;
        if (dst.length) score += 3;
        if (dst.length + amt === cap && (dst.length === 0 || topGroup(dst).count === dst.length)) score += 6;
        if (amt === src.length) score += 2;
        if (amt < g.count) score -= 4;
        if (!dst.length) score -= 2;
        out.push([f, t, score]);
      }
    }
    out.sort((a, b2) => b2[2] - a[2]);
    return out;
  }

  function dfs(b) {
    if (++nodes > maxNodes) { aborted = true; return false; }
    if (isSolved(b, cap)) return true;
    const k = keyOf(b);
    if (seen.has(k)) return false;
    seen.add(k);
    for (const [f, t] of candidates(b)) {
      const r = applyPour(b, f, t, cap);
      path.push([f, t]);
      if (dfs(r.board)) return true;
      path.pop();
      if (aborted) return false;
    }
    return false;
  }

  // Iterative deepening isn't needed; plain DFS on a closed set terminates.
  const ok = dfs(board);
  if (info) info.aborted = aborted; // null + not aborted = proven unsolvable
  return ok ? path.slice() : null;
}

/** Lower bound on moves left: every colour boundary, plus every extra bottle a colour sits at the bottom of. */
function movesLeft(board) {
  let h = 0; const base = new Map();
  for (const x of board) {
    if (!x.length) continue;
    base.set(x[0], (base.get(x[0]) || 0) + 1);
    for (let i = 1; i < x.length; i++) if (x[i] !== x[i - 1]) h++;
  }
  for (const v of base.values()) h += v - 1;
  return h;
}

/** Beam search for a short solution shorter than `limit` moves, or null if the beam finds none. */
export function shortSolution(board, { cap = CAPACITY, width = 150, limit = 200 } = {}) {
  if (isSolved(board, cap)) return [];
  const path = (n) => { const out = []; for (; n.up; n = n.up) out.push(n.move); return out.reverse(); };
  let layer = [{ b: board, up: null, move: null, h: 0 }];
  const seen = new Set([keyOf(board)]);
  for (let depth = 1; depth < limit && layer.length; depth++) {
    const next = [];
    for (const n of layer) for (let f = 0; f < n.b.length; f++) {
      const src = n.b[f];
      if (!src.length || isBottleComplete(src, cap)) continue;
      const uniform = topGroup(src).count === src.length;
      let usedEmpty = false;
      for (let t = 0; t < n.b.length; t++) {
        if (!n.b[t].length) { if (uniform || usedEmpty) continue; usedEmpty = true; }
        const r = applyPour(n.b, f, t, cap);
        if (!r) continue;
        const k = keyOf(r.board);
        if (seen.has(k)) continue;
        seen.add(k);
        const node = { b: r.board, up: n, move: [f, t], h: movesLeft(r.board) };
        if (isSolved(r.board, cap)) return path(node);
        next.push(node);
      }
    }
    next.sort((x, y) => x.h - y.h);
    layer = next.slice(0, width);
  }
  return null;
}

/** Hint: { plan: [[from, to], ...] } to a win, { dead: true } if the board can't be solved, or {} if unsure. */
export function hintFor(board, cap = CAPACITY) {
  const short = shortSolution(board, { cap, width: 80 });
  if (short) return { plan: short };
  const info = {};
  const s = solve(board, { cap, maxNodes: 60000, info });
  return s ? { plan: compactSolution(board, s, cap) } : info.aborted ? {} : { dead: true };
}

/** True when only a handful of positions are left to reach and none of them is a win. */
export function isStuck(board, cap = CAPACITY) {
  if (isSolved(board, cap)) return false;
  const info = {};
  return !solve(board, { cap, maxNodes: 150, info }) && !info.aborted;
}

/** Remove trivially redundant pairs (a->b then b->a with the same amount) from a solution. */
export function compactSolution(initial, moves, cap = CAPACITY) {
  // Greedy shortcutting: whenever a later state equals an earlier one, cut the loop.
  const states = [keyOf(initial)];
  const out = [];
  let b = cloneBoard(initial);
  for (const m of moves) {
    b = applyPour(b, m[0], m[1], cap).board;
    const k = keyOf(b);
    const idx = states.indexOf(k);
    if (idx >= 0) { states.length = idx + 1; out.length = idx; }
    else { states.push(k); out.push(m); }
  }
  return out;
}

// ---------- generator ----------
/**
 * Deterministic puzzle generator. Same (seed, difficulty) -> same board, always solvable.
 * Rejects boards that start with completed bottles, are under-fragmented, or that the
 * solver cannot crack within its node budget.
 */
export function generatePuzzle(seed, difficultyId = 'normal', opts = {}) {
  const d = DIFF_BY_ID[difficultyId] || DIFF_BY_ID.normal;
  const cap = CAPACITY;
  const colors = opts.colors || d.colors;
  const empty = opts.empty ?? d.empty;
  const baseSeed = typeof seed === 'number' ? seed >>> 0 : hashSeed(seed);
  for (let attempt = 0; attempt < 400; attempt++) {
    const rnd = mulberry32((baseSeed + Math.imul(attempt, 0x9e3779b1)) >>> 0);
    // pick a color palette subset deterministically
    const palette = COLORS.map((c) => c.id);
    for (let i = palette.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [palette[i], palette[j]] = [palette[j], palette[i]]; }
    const used = palette.slice(0, colors).sort((a, b) => a - b);
    const units = [];
    for (const c of used) for (let k = 0; k < cap; k++) units.push(c);
    for (let i = units.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [units[i], units[j]] = [units[j], units[i]]; }
    const board = [];
    for (let i = 0; i < colors; i++) board.push(units.slice(i * cap, i * cap + cap));
    for (let i = 0; i < empty; i++) board.push([]);
    if (board.some((b) => isBottleComplete(b, cap))) continue;
    // no bottle may have 3+ of the same color stacked
    if (board.some((b) => { for (let i = 2; i < b.length; i++) if (b[i] === b[i - 1] && b[i] === b[i - 2]) return true; return false; })) continue;
    const frag = fragmentation(board);
    if (frag < Math.min(d.minFrag, colors * 3)) continue;
    const sol = solve(board, { cap, maxNodes: opts.maxNodes || 120000 });
    if (!sol) continue;
    const compact = compactSolution(board, sol, cap);
    if (compact.length < d.minSolve) continue;
    const complexity = Math.round(frag * 1.5 + compact.length + colors * 2);
    return {
      seed: baseSeed, difficulty: d.id, board, capacity: cap, colors: used,
      solutionLength: compact.length, fragmentation: frag, complexity, attempt,
      mystery: !!d.mystery,
    };
  }
  throw new Error('generator exhausted attempts for ' + difficultyId);
}

/** Match rule presets per game mode. */
export function rulesFor(mode, puzzle) {
  const colors = puzzle.colors.length;
  switch (mode) {
    case 'speed':   return { undo: 3, timeLimit: (40 + colors * 14) * 1000, moveLimit: 0 };
    case 'limited': return { undo: 0, timeLimit: 0, moveLimit: Math.ceil(puzzle.solutionLength * 1.5) + 4 };
    default:        return { undo: 5, timeLimit: 15 * 60 * 1000, moveLimit: 0 };
  }
}

export const MODES = {
  classic: 'Classic Battle',
  speed: 'Speed Battle',
  limited: 'Limited Moves',
  bo3: 'Best of Three',
};
