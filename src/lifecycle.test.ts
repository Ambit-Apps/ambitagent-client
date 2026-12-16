import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALIVE_FILE, EXIT_FILE, STOP_FILE, classifyLastStop, startLifecycle, stateDir } from './lifecycle.js';

const START = '2026-12-13T22:00:00.000Z';
const ALIVE = '2026-12-14T06:26:00.000Z';

test('no records at all: first start, nothing to report', () => {
  assert.equal(classifyLastStop(null, null, null), null);
});

test('alive record with no stop and no exit: killed without a word, at the last alive tick', () => {
  assert.deepEqual(classifyLastStop({ startedAt: START, aliveAt: ALIVE }, null, null), {
    how: 'unclean', at: ALIVE, ranSeconds: 8 * 3600 + 26 * 60, exitCode: null, detail: null,
  });
});

test('a deliberate stop wins and keeps the exit code the wrapper saw', () => {
  const at = '2026-12-14T01:00:00.000Z';
  assert.deepEqual(
    classifyLastStop({ startedAt: START, aliveAt: at }, { how: 'shutdown', at, detail: 'SIGTERM' }, { exitCode: 0, at }),
    { how: 'shutdown', at, ranSeconds: 3 * 3600, exitCode: 0, detail: 'SIGTERM' },
  );
});

test('the wrapper saw an exit the daemon never explained', () => {
  const at = '2026-12-13T23:00:00.000Z';
  const r = classifyLastStop({ startedAt: START, aliveAt: at }, null, { exitCode: 1, at });
  assert.equal(r?.how, 'exited');
  assert.equal(r?.exitCode, 1);
  assert.equal(r?.ranSeconds, 3600);
});

test('a stop or exit from an EARLIER run never explains this one', () => {
  const old = '2026-12-12T10:00:00.000Z';
  const r = classifyLastStop({ startedAt: START, aliveAt: ALIVE }, { how: 'update', at: old }, { exitCode: 0, at: old });
  assert.equal(r?.how, 'unclean');
});

test('startLifecycle reports the last stop, clears it, and starts its own alive record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ambit-life-'));
  writeFileSync(join(dir, ALIVE_FILE), JSON.stringify({ startedAt: START, aliveAt: ALIVE }));
  writeFileSync(join(dir, EXIT_FILE), '\uFEFF' + JSON.stringify({ exitCode: 3, at: ALIVE }));
  const life = startLifecycle(dir, () => new Date('2026-12-14T17:00:00.000Z'));
  try {
    assert.equal(life.lastStop?.how, 'exited');
    assert.equal(life.lastStop?.exitCode, 3);
    assert.equal(existsSync(join(dir, EXIT_FILE)), false);
    assert.equal(JSON.parse(readFileSync(join(dir, ALIVE_FILE), 'utf8')).startedAt, '2026-12-14T17:00:00.000Z');
    life.recordStop('update', 'self-update');
    assert.equal(JSON.parse(readFileSync(join(dir, STOP_FILE), 'utf8')).how, 'update');
  } finally {
    life.close();
  }
});

test('state dir: the wrapper\'s folder wins, else the platform default', () => {
  assert.equal(stateDir({ AMBIT_STATE_DIR: 'X:\\s' }, 'win32'), 'X:\\s');
  // Without the wrapper's variable a Windows process is NOT the installed
  // agent (a dev client), so it must never write into the installed folder.
  assert.ok(!stateDir({ ProgramData: 'C:\\ProgramData' }, 'win32').includes('ProgramData'));
});
