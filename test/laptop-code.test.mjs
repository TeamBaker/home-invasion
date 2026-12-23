import test from 'node:test';
import assert from 'node:assert/strict';
import { makeLaptopCode, LAPTOP_CODE_ALPHABET } from '../js/util.js';

test('laptop code: 6 chars from the unambiguous alphabet, varies across draws', () => {
  assert.equal(LAPTOP_CODE_ALPHABET, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const c = makeLaptopCode();
    assert.match(c, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    seen.add(c);
  }
  assert.ok(seen.size > 190);
});
