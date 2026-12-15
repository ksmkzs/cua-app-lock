import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import create, {BANNER} from '../cua-filter.mjs';
import {appLocks} from '../app-lock.mjs';

const dirOf = () => mkdtempSync(join(tmpdir(), 'app-lock-filter-'));
const filter = (dir, env = {}) => create({env: {CUA_APP_LOCK_DIR: dir, ...env}});
const call = (code, session = 'S') => ({tool: 'js', session, args: {code}, meta: {}});
const text = (value, more = {}) => ({content: [{type: 'text', text: value}], ...more});
const mark = (key, asked = key) => `Error: <<cua-proxy:app-lock:${encodeURIComponent(key)}:${encodeURIComponent(asked)}>>`;
// Another agent session: a different process as far as the locks can tell.
const other = dir => ({locks: appLocks({dir}), who: {pid: process.ppid, session: 'other'}});

// The runtime as the guard sees it: cua.computer with the vendor's call shapes, and the request metadata.
function runtime({resolve = {}, safariGuard = false} = {}) {
  const sent = [];
  const computer = {target: 'mac', list_apps: async () => []};
  computer.get_app_state = async input => { sent.push(['get_app_state', input.app]); return {text: 'state', app: resolve[String(input.app).toLowerCase()] ?? input.app, screenshot: null}; };
  for (const name of ['click', 'type_text', 'press_key']) computer[name] = async input => { sent.push([name, input.app]); };
  // As in Sky, reads and enumeration consult the private client, even after a write to the proxy.
  const sky = new Proxy({}, {
    get: (_, key) => computer[key],
    ownKeys: () => Object.keys(computer),
    getOwnPropertyDescriptor: (_, key) => Object.getOwnPropertyDescriptor(computer, key),
  });
  const cua = {computer: sky};
  if (safariGuard) cua.ownedSafariGuard = true;
  // What the vendor's getApp does: one look, then methods bound to the app the look resolved to.
  cua.getApp = async target => {
    const app = (await computer.get_app_state({app: target, disableDiff: true})).app;
    return {click: index => computer.click({app, element_index: index}), typeText: value => computer.type_text({app, text: value}), getAXState: async () => (await computer.get_app_state({app})).text};
  };
  const context = vm.createContext({cua, nodeRepl: {requestMeta: {}}, Error, Object, Map, String, encodeURIComponent});
  context.globalThis = context;
  vm.runInContext(`try ${BANNER.trim()} catch (e) { globalThis.bannerError = e; }`, context);
  assert.equal(context.bannerError, undefined);
  const during = (meta, work) => { context.nodeRepl.requestMeta = meta === null ? {} : {'cua-proxy': {appLock: meta}}; return work(cua); };
  return {cua, sent, during};
}
const held = (...keys) => ({held: keys, shared: []});

test('a resolved bundle path and a CLI bundle ID share one lock, including for retained references', async () => {
  const dir = dirOf(), path = join(dir, 'Example.app');
  mkdirSync(join(path, 'Contents'), {recursive: true});
  writeFileSync(join(path, 'Contents', 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.example.Editor</string></dict></plist>');
  const made = filter(dir), otherAgent = other(dir);
  const {during, sent} = runtime({resolve: {editor: path}});
  const first = call('cua.getApp("Editor")');
  made.beforeCall(first);
  const error = await during(first.meta.appLock, cua => cua.getApp('Editor')).catch(e => e);
  otherAgent.locks.acquire('org.example.editor', otherAgent.who);
  assert.match(made.afterCall(first, text(error.message)).content[0].text, /in use by another/);
  assert.deepEqual(otherAgent.locks.list().map(l => l.app), ['org.example.editor']);
  otherAgent.locks.releaseAll(otherAgent.who);
  const second = call('cua.getApp("Editor")');
  made.beforeCall(second);
  const app = await during(second.meta.appLock, cua => cua.getApp('Editor'));
  await during(second.meta.appLock, () => app.click(3));
  const before = sent.length;
  await assert.rejects(during({...second.meta.appLock, held: []}, () => app.click(3)), /app-lock/);
  await assert.rejects(during({...second.meta.appLock, held: []}, cua => cua.computer.click({app: path})), /app-lock/);
  assert.equal(sent.length, before);
});

test('guard: an app this session does not hold is refused before any action, and named by what the runtime resolved', async () => {
  const {sent, during} = runtime({resolve: {'system settings': 'com.apple.systempreferences'}});
  await assert.rejects(during(held(), cua => cua.getApp('System Settings')), {message: '<<cua-proxy:app-lock:com.apple.systempreferences:System%20Settings>>'});
  assert.deepEqual(sent, [['get_app_state', 'System Settings']]);            // the one look that resolves the name
  await assert.rejects(during(held(), cua => cua.getApp('System Settings')), /app-lock:com\.apple\.systempreferences/);
  assert.equal(sent.length, 1, 'once the name is known nothing is sent at all');
  const app = await during(held('com.apple.systempreferences'), cua => cua.getApp('System Settings'));
  await during(held('com.apple.systempreferences'), () => app.click(3));
  assert.deepEqual(sent.slice(1), [['get_app_state', 'System Settings'], ['click', 'com.apple.systempreferences']]);
});

test('guard: a reference kept from an earlier call stops working when the app is no longer held', async () => {
  const {sent, during} = runtime({resolve: {notes: 'com.apple.Notes'}});
  const app = await during(held('com.apple.notes'), cua => cua.getApp('Notes'));
  sent.length = 0;
  await assert.rejects(during(held(), () => app.typeText('x')), /app-lock:com\.apple\.notes/);
  await assert.rejects(during(held('com.apple.other'), () => app.getAXState()), /app-lock:com\.apple\.notes/);
  assert.deepEqual(sent, []);
  await during(held('com.apple.notes'), () => app.typeText('x'));
  assert.deepEqual(sent, [['type_text', 'com.apple.Notes']]);
});

test('guard: shared apps pass, Safari passes only when the Safari filter guards it, an unmarked call is not checked', async () => {
  const plain = runtime({resolve: {safari: 'com.apple.Safari', finder: 'com.apple.finder'}});
  await assert.rejects(plain.during(held(), cua => cua.getApp('Safari')), /app-lock:com\.apple\.safari/);
  await plain.during({held: [], shared: ['com.apple.finder']}, cua => cua.getApp('Finder'));
  await plain.during(null, cua => cua.getApp('Safari'));
  const withSafari = runtime({resolve: {safari: 'com.apple.Safari'}, safariGuard: true});
  await withSafari.during(held(), cua => cua.getApp('Safari'));
});

test('guard: acting on an app through the low-level calls without getting it first is refused', async () => {
  const {sent, during} = runtime();
  await assert.rejects(during(held('com.x'), cua => cua.computer.click({app: 'com.x', element_index: 1})), /get the app with cua\.getApp/);
  assert.deepEqual(sent, []);
});

test('guard: an app identity that is an object is followed as well', async () => {
  const identity = {bundleId: 'com.Example.Obj', pid: 5};
  const {sent, during} = runtime({resolve: {example: identity}});
  await assert.rejects(during(held(), cua => cua.getApp('Example')), {message: '<<cua-proxy:app-lock:com.example.obj:Example>>'});
  const app = await during(held('com.example.obj'), cua => cua.getApp('Example'));
  await assert.rejects(during(held(), () => app.click(1)), /app-lock:com\.example\.obj/);
  await during(held('com.example.obj'), () => app.click(1));
  assert.deepEqual(sent.at(-1), ['click', identity]);
});

test('filter: a refused app is taken after the call and the model is told to run the code again; later calls carry it', () => {
  const dir = dirOf(), made = filter(dir);
  const first = call('let app = await cua.getApp("System Settings");');
  assert.equal(made.beforeCall(first), undefined);
  assert.deepEqual(first.meta.appLock, {held: [], shared: []});
  const told = made.afterCall(first, text(mark('com.apple.systempreferences', 'System Settings'), {isError: true}));
  assert.match(told.content[0].text, /^System Settings \(com\.apple\.systempreferences\) is now reserved for this session\. Nothing was sent to the app\. Run the same code again/);
  assert.equal(told.isError, true);
  const again = call('await app.click(3)');
  made.beforeCall(again);
  assert.deepEqual(again.meta.appLock.held, ['com.apple.systempreferences']);
  assert.deepEqual(made.afterCall(again, text('ok')), text('ok'));
});

test('filter: a name learnt once is taken before the code runs, also by a later filter instance', () => {
  const dir = dirOf(), one = filter(dir);
  const first = call('await cua.getApp("System Settings")');
  one.beforeCall(first);
  one.afterCall(first, text(mark('com.apple.systempreferences', 'System Settings')));
  one.close();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'aliases.json'), 'utf8')), {'system settings': 'com.apple.systempreferences'});
  const two = filter(dir), next = call("const s = await cua.getApp( 'system settings' ); await s.click(1)", 'T');
  two.beforeCall(next);
  assert.deepEqual(next.meta.appLock.held, ['com.apple.systempreferences']);
  const byId = call('await cua.getApp("com.apple.Notes")', 'T');
  two.beforeCall(byId);
  assert.deepEqual(byId.meta.appLock.held.sort(), ['com.apple.notes', 'com.apple.systempreferences']);
});

test('filter: an app another session has: plainly named code is not run; otherwise the refusal is explained', () => {
  const dir = dirOf(), made = filter(dir), {locks, who} = other(dir);
  locks.acquire('com.apple.systempreferences', who);
  const plain = call('await cua.getApp("com.apple.systempreferences")');
  const verdict = made.beforeCall(plain);
  assert.equal(verdict.result.isError, true);
  assert.match(verdict.result.content[0].text, /^com\.apple\.systempreferences is in use by another agent session at this moment .*Nothing was sent to the app\..*None of this code was run\.$/);
  const indirect = call('const name = "System Settings"; await cua.getApp(name)');
  made.beforeCall(indirect);
  const told = made.afterCall(indirect, text(mark('com.apple.systempreferences', 'System Settings')));
  assert.match(told.content[0].text, /^System Settings \(com\.apple\.systempreferences\) is in use by another agent session/);
  assert.match(told.content[0].text, /after 10 minutes without use/);
  assert.deepEqual(locks.list().map(l => l.session), ['other']);
});

test('filter: the end of a turn and a disconnect free the apps; Safari and shared apps are never taken ahead', () => {
  const dir = dirOf(), made = filter(dir, {CUA_APP_LOCK_SHARED: 'com.apple.finder'}), {locks, who} = other(dir);
  for (const [session, id] of [['S', 'com.a.one'], ['T', 'com.a.two']]) { const c = call(`await cua.getApp("${id}")`, session); made.beforeCall(c); }
  assert.equal(locks.acquire('com.a.one', who).ok, false);
  made.turnEnded({sessions: ['S']});
  assert.equal(locks.acquire('com.a.one', who).ok, true);
  assert.equal(locks.acquire('com.a.two', who).ok, false);
  made.close();
  assert.equal(locks.acquire('com.a.two', who).ok, true);
  const safari = call('await cua.getApp("com.apple.Safari"); await cua.getApp("com.apple.finder")');
  made.beforeCall(safari);
  assert.deepEqual(safari.meta.appLock, {held: [], shared: ['com.apple.finder']});
});

test('filter: other tools and results pass untouched; it can be switched off', () => {
  const dir = dirOf(), made = filter(dir);
  const reset = {tool: 'js_reset', session: 'S', args: {}, meta: {}};
  assert.equal(made.beforeCall(reset), undefined);
  assert.deepEqual(reset.meta, {});
  const result = text(mark('com.x'));
  assert.equal(made.afterCall(reset, result), result);
  assert.equal(create({env: {CUA_PROXY_APP_LOCK: 'off', CUA_APP_LOCK_DIR: dir}}), null);
  assert.equal(existsSync(join(dir, 'aliases.json')), false);
});
