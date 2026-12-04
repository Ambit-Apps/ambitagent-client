import test from 'node:test';
import assert from 'node:assert/strict';
import { retryOnDrop } from './executor.js';

// CG dispute runs 509 and 526 died with "TypeError: terminated" — a
// connection that closed under a request to the admin — while parked on the
// review screen. A dropped connection must be retried, not end the run.

const terminated = () => Object.assign(new TypeError('terminated'), {});

test('a dropped connection is retried and the answer comes through', async () => {
  let calls = 0;
  const got = await retryOnDrop(async () => {
    calls += 1;
    if (calls < 3) throw terminated();
    return 'ok';
  }, undefined, undefined, 5, 1);
  assert.equal(got, 'ok');
  assert.equal(calls, 3);
});

test('it gives up after the last try with the real error', async () => {
  let calls = 0;
  await assert.rejects(
    retryOnDrop(async () => { calls += 1; throw terminated(); }, undefined, undefined, 3, 1),
    /terminated/,
  );
  assert.equal(calls, 3);
});

test('a cancelled run is not retried', async () => {
  const ac = new AbortController();
  ac.abort(new Error('cancelled by user'));
  let calls = 0;
  await assert.rejects(
    retryOnDrop(async () => { calls += 1; throw terminated(); }, ac.signal, undefined, 5, 1),
    /cancelled by user/,
  );
  assert.equal(calls, 1);
});
