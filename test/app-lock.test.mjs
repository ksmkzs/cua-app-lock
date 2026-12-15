import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';
import {appLocks, appKey} from '../app-lock.mjs';

const here = () => mkdtempSync(join(tmpdir(), 'app-lock-'));
function world({idleMs = 60000} = {}) {
  const clock = {t: 1000000}, dead = new Set(), dir = here();
  const locks = appLocks({dir, idleMs, now: () => clock.t, alive: pid => !dead.has(pid)});
  return {clock, dead, dir, locks};
}
const A = {pid: 11, session: 'a'}, B = {pid: 22, session: 'b'};

test('the first session takes an app; another one is told who has it; the first keeps it', () => {
  const {locks, clock} = world();
  assert.deepEqual(locks.acquire('com.x.app', A), {ok: true, since: 1000000});
  clock.t += 7000;
  assert.deepEqual(locks.acquire('com.x.app', B), {ok: false, holder: {app: 'com.x.app', pid: 11, session: 'a', heldForS: 7, idleForS: 7}});
  assert.deepEqual(locks.acquire('com.x.app', A), {ok: true, since: 1000000});
  assert.deepEqual(locks.acquire('com.y.app', B), {ok: true, since: 1007000});
  assert.deepEqual(locks.list().map(l => [l.app, l.session]).sort(), [['com.x.app', 'a'], ['com.y.app', 'b']]);
});

test('two sessions of one process are different holders', () => {
  const {locks} = world();
  assert.equal(locks.acquire('app', {pid: 11, session: 'one'}).ok, true);
  assert.equal(locks.acquire('app', {pid: 11, session: 'two'}).ok, false);
});

test('an app becomes free when it is released, when its holder is idle too long, or when the holder is gone', () => {
  const {locks, clock, dead} = world({idleMs: 60000});
  locks.acquire('one', A); locks.acquire('two', A); locks.acquire('three', A);
  assert.equal(locks.release('one', B), false);
  assert.equal(locks.acquire('one', B).ok, false);
  assert.equal(locks.release('one', A), true);
  assert.equal(locks.acquire('one', B).ok, true);
  clock.t += 60001;
  assert.deepEqual(locks.acquire('two', B), {ok: true, since: clock.t});
  locks.acquire('three', A);
  dead.add(11);
  assert.equal(locks.acquire('three', B).ok, true);
});

test('refresh keeps what the holder still has and reports it; an expired lock is not revived', () => {
  const {locks, clock} = world({idleMs: 60000});
  locks.acquire('one', A);
  clock.t += 50000;
  locks.acquire('two', A);
  clock.t += 20000;                                   // 'one' idle for 70 s, 'two' for 20 s
  assert.deepEqual(locks.refresh(A), ['two']);
  clock.t += 50000;
  assert.deepEqual(locks.refresh(A), ['two']);
  assert.equal(locks.acquire('one', B).ok, true);
  assert.deepEqual(locks.refresh(B), ['one']);
});

test('releaseAll frees one session, or every session of a process', () => {
  const {locks} = world();
  locks.acquire('one', {pid: 11, session: 'a'}); locks.acquire('two', {pid: 11, session: 'c'}); locks.acquire('three', B);
  assert.deepEqual(locks.releaseAll({pid: 11, session: 'a'}), ['one']);
  assert.deepEqual(locks.releaseAll({pid: 11}), ['two']);
  assert.deepEqual(locks.list().map(l => l.app), ['three']);
});

test('a damaged lock file counts as free, and a mutex left by a dead process is cleared', () => {
  const {locks, dir} = world();
  locks.acquire('one', A);
  const file = join(dir, 'locks', readdirSync(join(dir, 'locks'))[0]);
  writeFileSync(file, '{not json');
  assert.equal(locks.acquire('one', B).ok, true);
  mkdirSync(join(dir, 'mutex'));
  const started = Date.now();
  assert.equal(locks.acquire('two', B).ok, true);
  assert.ok(Date.now() - started >= 4000, 'waits before removing a mutex someone may hold');
});

test('names are compared without case and outer space', () => {
  assert.equal(appKey('  com.Apple.Calculator '), 'com.apple.calculator');
});

test('processes racing for one app: exactly one gets it', async () => {
  const dir = here(), script = join(dir, 'race.mjs');
  writeFileSync(script, `import {appLocks} from ${JSON.stringify(fileURLToPath(new URL('../app-lock.mjs', import.meta.url)))};
const locks = appLocks({dir: ${JSON.stringify(dir)}, alive: () => true});
const until = Number(process.argv[2]); while (Date.now() < until) {}
process.stdout.write(locks.acquire('contested', {pid: process.pid, session: 's'}).ok ? 'won' : 'lost');`);
  const until = String(Date.now() + 1500);
  const results = await Promise.all(Array.from({length: 8}, () => new Promise(resolve => {
    let out = ''; const child = spawn(process.execPath, [script, until]);
    child.stdout.on('data', d => { out += d; }); child.once('exit', () => resolve(out));
  })));
  assert.equal(results.filter(r => r === 'won').length, 1, results.join(','));
  assert.equal(results.filter(r => r === 'lost').length, 7, results.join(','));
});

test('the commands: acquire, a second caller is refused, list, release', () => {
  const dir = here(), cli = fileURLToPath(new URL('../app-lock.mjs', import.meta.url));
  const run = (...args) => { const r = spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8', env: {...process.env, CUA_APP_LOCK_DIR: dir}}); return {status: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout) : null}; };
  const me = String(process.pid);
  assert.deepEqual(run('acquire', 'Com.Example.App', '--session', 'one', '--pid', me).status, 0);
  const second = run('acquire', 'com.example.app', '--session', 'two', '--pid', me);
  assert.equal(second.status, 1);
  assert.equal(second.out.holder.session, 'one');
  assert.deepEqual(run('list').out.map(l => l.app), ['com.example.app']);
  assert.deepEqual(run('release-all', '--session', 'one', '--pid', me).out, {released: ['com.example.app']});
  assert.deepEqual(run('list').out, []);
  assert.equal(run('acquire', 'x').status, 64);
});
