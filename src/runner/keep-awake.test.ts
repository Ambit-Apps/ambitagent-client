import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createKeepAwake, keepAwakeCommand } from './keep-awake.js';

const quiet = { info() {}, warn() {} };

function fakeSpawn() {
  const calls: Array<{ cmd: string; args: string[]; opts: unknown }> = [];
  const kids: Array<EventEmitter & { killed: boolean }> = [];
  const spawn = (cmd: string, args: string[], opts: unknown) => {
    calls.push({ cmd, args, opts });
    const k = Object.assign(new EventEmitter(), { killed: false, pid: 4242, kill() { k.killed = true; k.emit('exit'); return true; } });
    kids.push(k);
    return k as unknown as ChildProcess;
  };
  return { spawn, calls, kids };
}

test('macOS uses caffeinate, tied to the daemon so a crash cannot leave the Mac awake', () => {
  assert.deepEqual(keepAwakeCommand('darwin', 123), { cmd: 'caffeinate', args: ['-i', '-w', '123'] });
});

test('Windows: PowerShell with no window and none of the flags antivirus reads as hiding, system-required only, exits with the daemon', () => {
  const c = keepAwakeCommand('win32', 123)!;
  assert.equal(c.cmd, 'powershell.exe');
  assert.ok(!c.args.includes('Bypass') && !c.args.includes('-ExecutionPolicy'));
  assert.ok(!c.args.includes('Hidden') && !c.args.includes('-WindowStyle'));
  const script = c.args.at(-1)!;
  assert.match(script, /SetThreadExecutionState\(\[uint32\]2147483649\)/); // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, no DISPLAY_REQUIRED
  assert.match(script, /Get-Process -Id 123/);
});

test('one helper for overlapping runs: started by the first, stopped by the last', () => {
  const f = fakeSpawn();
  const ka = createKeepAwake(quiet, { spawn: f.spawn, platform: 'darwin', pid: 1, env: {} });
  const a = ka.hold('1');
  const b = ka.hold('2');
  assert.equal(f.calls.length, 1);
  a();
  assert.equal(f.kids[0].killed, false, 'still a run going');
  b();
  assert.equal(f.kids[0].killed, true);
  assert.equal(ka.holders, 0);
});

test('releasing twice is harmless and does not steal another run\'s hold', () => {
  const f = fakeSpawn();
  const ka = createKeepAwake(quiet, { spawn: f.spawn, platform: 'win32', pid: 1, env: {} });
  const a = ka.hold('1');
  ka.hold('2');
  a(); a();
  assert.equal(ka.holders, 1);
  assert.equal(f.kids[0].killed, false);
});

test('a helper that cannot start never fails the run', () => {
  const ka = createKeepAwake(quiet, { spawn: () => { throw new Error('ENOENT'); }, platform: 'darwin', pid: 1, env: {} });
  const release = ka.hold('1');
  assert.doesNotThrow(release);
});

test('AMBIT_KEEP_AWAKE=0 turns it off', () => {
  const f = fakeSpawn();
  const ka = createKeepAwake(quiet, { spawn: f.spawn, platform: 'darwin', pid: 1, env: { AMBIT_KEEP_AWAKE: '0' } });
  ka.hold('1')();
  assert.equal(f.calls.length, 0);
});

function fakeTimers() {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimer: (t: unknown) => { (t as { cleared: boolean }).cleared = true; },
  };
}

test('hard limit: a run is never held awake past 6 hours, even if it never ends', () => {
  const f = fakeSpawn();
  const t = fakeTimers();
  const ka = createKeepAwake(quiet, { spawn: f.spawn, platform: 'darwin', pid: 1, env: {}, setTimer: t.setTimer, clearTimer: t.clearTimer });
  const release = ka.hold('stuck');
  assert.equal(t.timers[0].ms, 6 * 3_600_000);
  t.timers[0].fn(); // 6 hours pass
  assert.equal(f.kids[0].killed, true, 'computer may sleep again');
  assert.equal(ka.holders, 0);
  assert.doesNotThrow(release); // the run finishing later is harmless
  assert.equal(ka.holders, 0);
});

test('hard limit is per run: one stuck run timing out does not drop a newer run\'s hold', () => {
  const f = fakeSpawn();
  const t = fakeTimers();
  const ka = createKeepAwake(quiet, { spawn: f.spawn, platform: 'win32', pid: 1, env: {}, setTimer: t.setTimer, clearTimer: t.clearTimer });
  ka.hold('old');
  ka.hold('new');
  t.timers[0].fn();
  assert.equal(ka.holders, 1);
  assert.equal(f.kids[0].killed, false);
});

test('a run that ends normally cancels its limit timer', () => {
  const t = fakeTimers();
  const ka = createKeepAwake(quiet, { spawn: fakeSpawn().spawn, platform: 'darwin', pid: 1, env: {}, setTimer: t.setTimer, clearTimer: t.clearTimer });
  ka.hold('1')();
  assert.equal(t.timers[0].cleared, true);
});
