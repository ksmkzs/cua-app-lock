// App-lock filter for cua-proxy: through CUA, an app is used by one agent session at a time.
// (Drop a link to this file into the proxy's filters.d directory.)
//
// macOS CUA addresses an app, not a window, so two sessions in the same app act on the same
// window and undo each other's work. So:
//   before a call  the apps this session holds are marked as used, and an app the code names
//                  plainly, cua.getApp("…"), is taken; when another session has it, the code is
//                  not run at all;
//   during it      a guard inside the runtime refuses every action on an app this session does
//                  not hold, before anything is sent to the app;
//   after it       an app the guard refused is taken if it is free, and the model is told to run
//                  the code again, or that the app is in use.
// A session lets go of its apps when its turn ends, when the client disconnects, when its process
// ends, or after the idle time. Safari is left to the Safari filter when that one is installed:
// there every session has a window of its own.
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {appKey, appLocks, defaultDir, idleMsOf} from './app-lock.mjs';

const MARK = /(?:Error: )?<<cua-proxy:app-lock:([^:>]*):([^:>]*)>>/g;
const LITERAL = /getApp\(\s*(["'\x60])([^"'\x60\\\n$]{1,200})\1\s*\)/g;
const BUNDLE_ID = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const SAFARI = 'com.apple.safari';

// Sky dispatches property reads to a private client. Wrap the two public entry points
// independently: app methods close over that original client.
export const BANNER = `{
  const c = globalThis.cua, h = c?.computer;
  if (h && typeof h.get_app_state === 'function' && !c.appLockGuard) {
    Object.defineProperty(c, 'appLockGuard', {value: true});
    const known = new Map();
    const state = () => globalThis.nodeRepl.requestMeta?.['cua-proxy']?.appLock;
    const idOf = app => typeof app === 'string' ? app.trim().toLowerCase() : app;
    const nameOf = app => typeof app === 'string' ? app : String(app?.bundleIdentifier ?? app?.bundleId ?? app?.bundle_id ?? app?.appId ?? app?.id ?? app?.name ?? '');
    const need = (resolved, asked) => {
      const s = state();
      if (!s) return;
      const key = resolved.startsWith('/') ? s.paths?.[resolved] : resolved.toLowerCase();
      if (key === '${SAFARI}' && c.ownedSafariGuard === true) throw new Error('cua-proxy: use cua.getApp("Safari") to select the owned window.');
      if (key && (s.held.includes(key) || s.shared.includes(key))) return;
      throw new Error('<<cua-proxy:app-lock:' + encodeURIComponent(resolved.startsWith('/') ? resolved : key) + ':' + encodeURIComponent(nameOf(asked)) + '>>');
    };
    const computer = {...h};
    for (const [name, real] of Object.entries(h)) {
      if (typeof real !== 'function' || name === 'list_apps') continue;
      computer[name] = async (input, ...rest) => {
        const asked = input?.app;
        if (asked === undefined || asked === null || !state()) return real.call(h, input, ...rest);
        const id = idOf(asked);
        if (known.has(id)) { need(known.get(id), asked); return real.call(h, input, ...rest); }
        if (name !== 'get_app_state') throw new Error('cua-proxy: get the app with cua.getApp(...) before acting on it. Nothing was sent to it.');
        // The first look at an app tells which app the name means; nothing is shown or done before the check.
        const seen = await real.call(h, input, ...rest);
        const key = nameOf(seen?.app).trim();
        if (!key) throw new Error('cua-proxy: the app identity could not be resolved.');
        known.set(id, key); known.set(idOf(seen.app), key);
        need(key, asked);
        return seen;
      };
    }
    c.computer = computer;
    const getApp = c.getApp;
    c.getApp = async (target, ...args) => {
      if (c.ownedSafariGuard === true && typeof target === 'string' &&
          /^(?:safari|com\\.apple\\.safari|[^"'\x60]*\\/safari\\.app\\/?)$/i.test(target.trim())) return getApp.call(c, target, ...args);
      const id = idOf(target);
      if (state() && typeof target === 'string') {
        if (!known.has(id)) await computer.get_app_state({app: target, disableDiff: true});
        need(known.get(id), target);
      }
      const resolved = known.get(id);
      const app = await getApp.call(c, resolved?.startsWith('/') ? resolved : target, ...args);
      return Object.fromEntries(Object.entries(app).map(([name, value]) => [name,
        typeof value !== 'function' ? value : async (...args) => {
          if (state() && !resolved) throw new Error('cua-proxy: get the app again before acting on it.');
          need(resolved, target);
          return value.apply(app, args);
        }]));
    };
  }
}
`;

const minutes = ms => { const m = Math.round(ms / 60000); return m === 1 ? '1 minute' : `${m} minutes`; };
const span = seconds => seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;

export default function create({env = process.env, log = () => {}} = {}) {
  if (env.CUA_PROXY_APP_LOCK === 'off' || process.platform !== 'darwin') return null;
  const dir = defaultDir(env), locks = appLocks({dir, idleMs: idleMsOf(env)});
  const shared = (env.CUA_APP_LOCK_SHARED ?? '').split(',').map(appKey).filter(Boolean);
  const holder = session => ({pid: process.pid, session});
  const paths = new Map();

  // What a name was resolved to earlier (by the runtime), so that a plain getApp("name") can be
  // taken before the code runs. A wrong entry costs nothing: the guard decides from the runtime's answer.
  const aliasFile = join(dir, 'aliases.json');
  let aliases = {};
  try { aliases = JSON.parse(readFileSync(aliasFile, 'utf8')) ?? {}; } catch { /* none yet */ }
  const learn = (asked, key) => {
    const name = appKey(asked);
    if (!name || name === key || aliases[name] === key) return;
    aliases[name] = key;
    try { mkdirSync(dir, {recursive: true}); writeFileSync(aliasFile, JSON.stringify(aliases, null, 1)); }
    catch (error) { log(`app-lock: ${aliasFile} was not written: ${error.message}`); }
  };
  const named = code => {
    const keys = new Set();
    for (const [, , name] of code.matchAll(LITERAL)) {
      const id = appKey(name), alias = aliases[id];
      const key = typeof alias === 'string' && !alias.startsWith('/') ? alias : BUNDLE_ID.test(id) && !id.endsWith('.app') ? id : null;
      if (key && key !== SAFARI && !shared.includes(key)) keys.add(key);
    }
    return keys;
  };
  const label = (key, asked) => asked && appKey(asked) !== key ? `${asked} (${key})` : key;
  const busy = (key, asked, other) => `${label(key, asked)} is in use by another agent session at this moment ` +
    `(for ${span(other.heldForS)}; its last action there was ${span(other.idleForS)} ago). Nothing was sent to the app. ` +
    `Apps are used by one agent session at a time. It becomes free when that session's turn ends, or after ${minutes(locks.idleMs)} without use. ` +
    'Do other work first and try again later; do not use another tool to reach the same app meanwhile.';
  const ready = (key, asked) => `${label(key, asked)} is now reserved for this session. Nothing was sent to the app. ` +
    'Run the same code again; if this session used the app before, observe it first, because another session may have used it in between.';

  return {
    name: 'app-lock',
    banner: BANNER,
    beforeCall(call) {
      if (call.tool !== 'js' || typeof call.args.code !== 'string') return;
      const who = holder(call.session);
      const held = new Set(locks.refresh(who));
      for (const key of named(call.args.code)) {
        if (held.has(key)) continue;
        const taken = locks.acquire(key, who);
        if (!taken.ok) return {result: {isError: true, content: [{type: 'text', text: busy(key, null, taken.holder) + ' None of this code was run.'}]}};
        held.add(key);
      }
      call.meta.appLock = {held: [...held], shared};
      if (paths.size) call.meta.appLock.paths = Object.fromEntries(paths);
    },
    afterCall(call, result) {
      if (!call.meta.appLock || !Array.isArray(result?.content)) return result;
      if (!result.content.some(item => typeof item?.text === 'string' && item.text.includes('<<cua-proxy:app-lock:'))) return result;
      const who = holder(call.session);
      const content = result.content.map(item => typeof item?.text !== 'string' ? item : {...item, text: item.text.replace(MARK, (whole, key, asked) => {
        try { key = decodeURIComponent(key); asked = decodeURIComponent(asked); } catch { return whole; }
        if (key.startsWith('/') && key.toLowerCase().endsWith('.app')) {
          const path = key;
          try {
            key = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', '--', join(path, 'Contents', 'Info.plist')], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim().toLowerCase();
          } catch { return 'cua-proxy: could not read the resolved app bundle identifier. No action was sent.'; }
          if (!BUNDLE_ID.test(key)) return 'cua-proxy: invalid resolved app bundle identifier. No action was sent.';
          paths.set(path, key);
          learn(asked, key);
          if (shared.includes(key) || (key === SAFARI && call.meta.safari)) return 'The app identity is now known. Run the call again.';
        }
        learn(asked, key);
        const taken = locks.acquire(key, who);
        return taken.ok ? ready(key, asked) : busy(key, asked, taken.holder);
      })});
      return {...result, content};
    },
    turnEnded({sessions: ended = []} = {}) {
      for (const session of ended) locks.releaseAll(holder(String(session)));
    },
    close() {
      locks.releaseAll({pid: process.pid});
    },
  };
}
