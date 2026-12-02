import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pourAmount, applyPour, isSolved, isBottleComplete, topGroup, completedIndices,
  generatePuzzle, solve, replay, DIFFICULTIES, progressPercent, fragmentation,
} from '../shared/engine.js';

test('valid pour onto matching color moves the whole top group', () => {
  const b = [[1, 2, 2], [3, 2], [], [4]];
  assert.equal(pourAmount(b, 0, 1), 2);
  const r = applyPour(b, 0, 1);
  assert.deepEqual(r.board[0], [1]);
  assert.deepEqual(r.board[1], [3, 2, 2, 2]);
  assert.deepEqual(b[0], [1, 2, 2], 'original board untouched');
});

test('any color may go into an empty bottle', () => {
  assert.equal(pourAmount([[5, 6], []], 0, 1), 1);
});

test('pour onto a different top color is rejected', () => {
  assert.equal(pourAmount([[1, 2], [3]], 0, 1), 0);
  assert.equal(applyPour([[1, 2], [3]], 0, 1), null);
});

test('capacity is never exceeded and partial group pours fill to the brim', () => {
  const b = [[1, 2, 2, 2], [4, 4, 2]];
  assert.equal(pourAmount(b, 0, 1), 1);
  assert.equal(pourAmount([[1], [1, 1, 1, 1]], 0, 1), 0);
});

test('empty source / same bottle / out-of-range are rejected', () => {
  assert.equal(pourAmount([[], [1]], 0, 1), 0);
  assert.equal(pourAmount([[1], [1]], 0, 0), 0);
  assert.equal(pourAmount([[1], [1]], 0, 9), 0);
});

test('top group detection', () => {
  assert.deepEqual(topGroup([1, 2, 2, 2]), { color: 2, count: 3 });
  assert.deepEqual(topGroup([]), { color: -1, count: 0 });
});

test('completion detection', () => {
  assert.ok(isBottleComplete([3, 3, 3, 3]));
  assert.ok(!isBottleComplete([3, 3, 3]));
  assert.ok(isSolved([[1, 1, 1, 1], [], [2, 2, 2, 2]]));
  assert.ok(!isSolved([[1, 1, 1], [1], [2, 2, 2, 2]]));
  assert.deepEqual(completedIndices([[1, 1, 1, 1], [2], [3, 3, 3, 3]]), [0, 2]);
  assert.equal(progressPercent([[1, 1, 1, 1], []]), 100);
});

test('generator is deterministic for the same seed', () => {
  const a = generatePuzzle('match-42', 'hard');
  const b = generatePuzzle('match-42', 'hard');
  assert.deepEqual(a.board, b.board);
  const c = generatePuzzle('match-43', 'hard');
  assert.notDeepEqual(a.board, c.board);
});

test('every difficulty generates solvable boards with correct color counts', () => {
  for (const d of DIFFICULTIES) {
    for (let s = 0; s < 6; s++) {
      const p = generatePuzzle(`t-${d.id}-${s}`, d.id);
      assert.equal(p.board.length, d.colors + d.empty);
      const counts = new Map();
      for (const x of p.board.flat()) counts.set(x, (counts.get(x) || 0) + 1);
      assert.equal(counts.size, d.colors);
      for (const v of counts.values()) assert.equal(v, 4);
      assert.ok(p.board.every((bt) => bt.length <= 4));
      assert.ok(!p.board.some((bt) => isBottleComplete(bt)), 'no pre-completed bottles');
      const sol = solve(p.board);
      assert.ok(sol, `${d.id} solvable`);
      assert.ok(replay(p.board, sol).solved);
      assert.ok(p.solutionLength >= d.minSolve);
    }
  }
});

test('difficulty scales real complexity, not only colour count', () => {
  const avg = (id) => {
    let s = 0;
    for (let i = 0; i < 5; i++) s += generatePuzzle('cx' + i, id).complexity;
    return s / 5;
  };
  assert.ok(avg('beginner') < avg('normal'));
  assert.ok(avg('normal') < avg('expert'));
  assert.ok(avg('expert') < avg('impossible'));
});

test('replay rejects an illegal move in the middle of a sequence', () => {
  const r = replay([[1, 2], [3], []], [[0, 2], [0, 1]]);
  assert.equal(r.ok, false);
  assert.equal(r.at, 1);
});

test('fragmentation counts boundaries', () => {
  assert.equal(fragmentation([[1, 2, 1, 1], [3, 3]]), 2);
});
