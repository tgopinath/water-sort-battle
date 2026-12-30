import test from 'node:test';
import assert from 'node:assert/strict';
import { solve, replay, isStuck, hintFor, isSolved, compactSolution, colorCount, CAPACITY } from '../shared/engine.js';
import { getLevel, LEVEL_COUNT, WORLDS, WORLD_SIZE, starsFor, starGoals, worldOf } from '../shared/levels.js';

test('120 journey levels: every one is well formed, unsolved and solvable', () => {
  assert.equal(LEVEL_COUNT, WORLDS.length * WORLD_SIZE);
  for (let n = 1; n <= LEVEL_COUNT; n++) {
    const l = getLevel(n), units = {};
    for (const c of l.board.flat()) units[c] = (units[c] || 0) + 1;
    assert.ok(Object.values(units).every((k) => k === CAPACITY), `level ${n} colour counts`);
    assert.ok(!isSolved(l.board));
    const s = solve(l.board); assert.ok(s, `level ${n} solvable`);
    assert.ok(replay(l.board, s).solved);
    assert.ok(l.par <= compactSolution(l.board, s).length, `level ${n} par`);
  }
  assert.equal(getLevel(0), null); assert.equal(getLevel(121), null); assert.equal(getLevel('x'), null);
  assert.equal(worldOf(1), 0); assert.equal(worldOf(20), 0); assert.equal(worldOf(21), 1); assert.equal(worldOf(120), 5);
});
test('levels get more colours over the journey', () => {
  assert.equal(colorCount(getLevel(1).board), 2);
  assert.ok(colorCount(getLevel(120).board) >= 12);
});
test('stars: par is always three, any finish is at least one, hints cap at two', () => {
  for (const par of [3, 12, 39]) {
    const g = starGoals(par);
    assert.equal(starsFor(par, par), 3); assert.equal(starsFor(par, g.three), 3); assert.equal(starsFor(par, g.three + 1), 2);
    assert.equal(starsFor(par, g.two + 1), 1); assert.equal(starsFor(par, 9999), 1); assert.equal(starsFor(par, par, 1), 2);
  }
});
test('following hints solves a level, and hints spot a dead board', () => {
  for (const n of [1, 15, 60, 100, 120]) {
    const { board, par } = getLevel(n), { plan } = hintFor(board);
    assert.ok(replay(board, plan).solved, `level ${n} hint`); assert.ok(plan.length <= par * 1.3 + 2, `level ${n} hint length ${plan.length} vs ${par}`);
  }
  const dead = [[0, 1, 0, 1], [1, 0, 1, 0]];
  assert.ok(hintFor(dead).dead); assert.ok(isStuck(dead));
  assert.ok(!isStuck(getLevel(1).board)); assert.ok(!isStuck([[0, 0, 0, 0], []]));
});
