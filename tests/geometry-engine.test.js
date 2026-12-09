import test from 'node:test';
import assert from 'node:assert/strict';
import { bearingDifference, chooseShapeOrientation } from '../src/geometry-engine.js';

test('bearing difference handles the north crossing without a 358 degree jump', () => {
  assert.equal(bearingDifference(359, 1), 2);
  assert.equal(bearingDifference(1, 359), 2);
  assert.equal(bearingDifference(90, 270), 180);
});

test('shape orientation follows the lower ordered-stop transition score', () => {
  const forward = { name: 'forward', score: 12500, endpointWaste: 40 };
  const backward = { name: 'backward', score: 8800, endpointWaste: 65 };
  assert.equal(chooseShapeOrientation(forward, backward), backward);
});

test('shape orientation uses endpoint coverage as a deterministic tie breaker', () => {
  const forward = { name: 'forward', score: 1000, endpointWaste: 90 };
  const backward = { name: 'backward', score: 1000.4, endpointWaste: 25 };
  assert.equal(chooseShapeOrientation(forward, backward), backward);
});
