import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeedWindow } from '../src/metrics.mjs';

test('unattended throughput sampling stays bounded without any UI reads', () => {
  const window = new SpeedWindow();
  for (let i = 0; i <= 100000; i++) window.add(i * 200, i * 200);
  assert.ok(window.points.length <= 27);
  assert.equal(window.rate(20000000, 20000000), 1000);
});

test('speed becomes zero after an idle window', () => {
  const window = new SpeedWindow();
  window.add(0, 0); window.add(2000, 1000);
  assert.equal(window.rate(2000, 1000), 2000);
  assert.equal(window.rate(2000, 7000), 0);
});
