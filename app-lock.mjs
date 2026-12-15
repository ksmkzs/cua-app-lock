#!/usr/bin/env node
// app-lock: one agent session at a time per app.
//
// A lock is one small JSON file in a shared directory. A session holds an app until it lets go,
// its process ends, or it has not used the app for the idle time. Nothing here knows about a
// particular computer-use runtime, so any tool that drives apps on this Mac can take part
// (as a module, or through the commands at the bottom).
import {mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const DEFAULT_IDLE_S = 600;
/** Apps are named by bundle identifier where it is known; names are compared without case. */
export const appKey = name => String(name).trim().toLowerCase();
export const defaultDir = (env = process.env) => env.CUA_APP_LOCK_DIR ?? join(homedir(), 'Library', 'Application Support', 'cua-app-lock');
export const idleMsOf = (env = process.env) => {
  const seconds = Number(env.CUA_APP_LOCK_IDLE_S);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_IDLE_S) * 1000;
};

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const processAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

/**
 * The locks kept in `dir`. A holder is {pid, session}: the process that must stay alive and the
 * agent session inside it. Every function is synchronous and takes a few milliseconds.
 */
export function appLocks({dir = defaultDir(), idleMs = idleMsOf(), now = Date.now, alive = processAlive} = {}) {
  const locks = join(dir, 'locks'), mutex = join(dir, 'mutex');
  const fileOf = app => join(locks, createHash('sha256').update(app).digest('hex').slice(0, 32) + '.json');
  const read = file => {
    try {
      const record = JSON.parse(readFileSync(file, 'utf8'));
      return record && typeof record.app === 'string' && Number.isInteger(record.pid) ? record : null;
    } catch { return null; }
  };
  const write = (file, record) => { const draft = `${file}.${process.pid}.tmp`; writeFileSync(draft, JSON.stringify(record)); renameSync(draft, file); };
  const live = record => Boolean(record) && alive(record.pid) && now() - record.used <= idleMs;
  const mine = (record, holder) => record.pid === holder.pid && (holder.session === undefined || record.session === holder.session);
  const view = record => ({app: record.app, pid: record.pid, session: record.session,
    heldForS: Math.max(0, Math.round((now() - record.since) / 1000)), idleForS: Math.max(0, Math.round((now() - record.used) / 1000))});
  const all = () => {
    try { return readdirSync(locks).filter(name => name.endsWith('.json')).map(name => join(locks, name)); }
    catch { return []; }
  };

  // Every change is made by one process at a time, so two sessions cannot both take a free app.
  function exclusive(work) {
    mkdirSync(locks, {recursive: true});
    for (let waited = 0; ; waited += 5) {
      try { mkdirSync(mutex); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // It is held for milliseconds; one that stays was left behind by a process that died.
        let age = 0;
        try { age = Date.now() - statSync(mutex).mtimeMs; } catch { continue; }
        if (age > 5000 || waited > 5000) { try { rmdirSync(mutex); } catch { /* someone else removed it */ } continue; }
        pause(5);
      }
    }
    try { return work(); } finally { try { rmdirSync(mutex); } catch { /* removed as stale by another process */ } }
  }

  return {
    dir,
    idleMs,
    /** Take the app, or keep it. {ok: true, since} or {ok: false, holder} when another session has it. */
    acquire(app, holder) {
      return exclusive(() => {
        const file = fileOf(app), found = read(file), at = now();
        if (live(found) && !mine(found, holder)) return {ok: false, holder: view(found)};
        const record = {app, pid: holder.pid, session: holder.session, since: live(found) ? found.since : at, used: at};
        write(file, record);
        return {ok: true, since: record.since};
      });
    },
    /** Mark every app the holder still has as used now. Returns those apps. */
    refresh(holder) {
      return exclusive(() => {
        const kept = [];
        for (const file of all()) {
          const record = read(file);
          if (!record || !mine(record, holder)) continue;
          if (!live(record)) { rmSync(file, {force: true}); continue; }
          write(file, {...record, used: now()});
          kept.push(record.app);
        }
        return kept;
      });
    },
    /** Let go of one app. True when the holder had it. */
    release(app, holder) {
      return exclusive(() => {
        const file = fileOf(app), found = read(file);
        if (!found || !mine(found, holder)) return false;
        rmSync(file, {force: true});
        return true;
      });
    },
    /** Let go of everything the holder has ({pid} alone: every session of that process). Returns the apps. */
    releaseAll(holder) {
      return exclusive(() => {
        const freed = [];
        for (const file of all()) {
          const record = read(file);
          if (record && mine(record, holder)) { rmSync(file, {force: true}); freed.push(record.app); }
        }
        return freed;
      });
    },
    /** The apps in use now. Locks whose holder is gone or idle are removed on the way. */
    list() {
      return exclusive(() => {
        const held = [];
        for (const file of all()) {
          const record = read(file);
          if (live(record)) held.push(view(record)); else rmSync(file, {force: true});
        }
        return held;
      });
    },
  };
}

// Commands, for tools that are not written in JavaScript (a hook, a shell script):
//   app-lock list
//   app-lock acquire <app> --session ID [--pid N]     exit 0: held; exit 1: another session has it
//   app-lock release <app> --session ID [--pid N]
//   app-lock release-all --session ID [--pid N]
// --pid is the process whose end frees the lock; it defaults to the caller of this command.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [command, ...rest] = process.argv.slice(2);
  const option = name => { const at = rest.indexOf(name); return at >= 0 ? rest[at + 1] : undefined; };
  const app = rest[0] && !rest[0].startsWith('--') ? appKey(rest[0]) : undefined;
  const holder = {pid: Number(option('--pid') ?? process.ppid), session: option('--session')};
  const usage = () => { process.stderr.write('usage: app-lock list | acquire <app> --session ID [--pid N] | release <app> --session ID [--pid N] | release-all --session ID [--pid N]\n'); process.exit(64); };
  const say = value => process.stdout.write(JSON.stringify(value) + '\n');
  const locks = appLocks();
  if (command === 'list') say(locks.list());
  else if (!Number.isInteger(holder.pid) || holder.session === undefined) usage();
  else if (command === 'acquire' && app) { const result = locks.acquire(app, holder); say(result); process.exit(result.ok ? 0 : 1); }
  else if (command === 'release' && app) say({released: locks.release(app, holder)});
  else if (command === 'release-all') say({released: locks.releaseAll(holder)});
  else usage();
}
