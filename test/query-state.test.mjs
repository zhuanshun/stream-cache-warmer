import test from 'node:test';
import assert from 'node:assert/strict';
import { Revision, LatestRequest } from '../src/web/query-state.js';

test('changing scope discards old rows and queues the latest group while a request is pending', async () => {
  const gate = new LatestRequest();
  const applied = [], calls = [];
  let scope = 'group-A', resolveA, resolveB, startedB;
  const bStarted = new Promise(resolve => { startedB = resolve; });
  const load = () => {
    calls.push(scope);
    if (scope === 'group-A') return new Promise(resolve => { resolveA = resolve; });
    startedB(); return new Promise(resolve => { resolveB = resolve; });
  };
  const pending = gate.run(load, value => applied.push(value));
  scope = 'group-B'; gate.invalidate();
  gate.run(load, value => applied.push(value));
  resolveA('old A rows'); await bStarted; resolveB('current B rows'); await pending;
  assert.deepEqual(applied, ['current B rows']);
  assert.deepEqual(calls, ['group-A', 'group-B']);
});

test('an old select-all response cannot restore selection after a group change or clear action', async () => {
  const selection = new Revision();
  let selected = ['visible-A'], resolve;
  const ticket = selection.capture();
  const request = new Promise(done => { resolve = done; }).then(value => selection.apply(ticket, () => { selected = value; }));
  selection.invalidate(); selected = [];
  resolve(['hidden-A-1', 'hidden-A-2']); await request;
  assert.deepEqual(selected, []);
  selection.apply(selection.capture(), () => { selected = ['visible-B']; });
  assert.deepEqual(selected, ['visible-B']);
});

test('a stale network failure does not prevent loading the latest scope', async () => {
  const gate = new LatestRequest();
  let rejectOld;
  const applied = [];
  const pending = gate.run(() => new Promise((resolve, reject) => { rejectOld = reject; }), value => applied.push(value));
  gate.invalidate();
  gate.run(async () => 'latest', value => applied.push(value));
  rejectOld(new Error('old request failed')); await pending;
  assert.deepEqual(applied, ['latest']);
});
