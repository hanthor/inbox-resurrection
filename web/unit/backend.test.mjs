// Unit tests for web/backend.js (the Backend adapter). The file is a classic
// browser script that assigns window.Backend, so it is evaluated in a vm
// context with stubbed localStorage, prompt and fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../backend.js', import.meta.url), 'utf8');

function load({ store = {}, prompts = [], fetchImpl } = {}) {
  const calls = [];
  const asked = [];
  const window = {};
  const ctx = vm.createContext({
    window,
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    prompt: (msg, def) => { asked.push({ msg, def }); return prompts.shift(); },
    fetch: async (url, opts) => {
      calls.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : undefined });
      return fetchImpl(url, opts);
    },
    Date,
    JSON,
  });
  vm.runInContext(SRC, ctx);
  return { Backend: window.Backend, store, calls, asked };
}

const ok = (json) => ({ ok: true, status: 200, json: async () => json });
const fail = (status) => ({ ok: false, status, json: async () => ({}) });
const CONFIGURED = { 'inbox-backend-url': 'http://b', 'inbox-token': 'tok' };

test('on is true only when both the URL and the token are stored', () => {
  assert.equal(load().Backend.on, false);
  assert.equal(load({ store: { 'inbox-backend-url': 'http://b' } }).Backend.on, false);
  assert.equal(load({ store: { 'inbox-token': 'tok' } }).Backend.on, false);
  assert.equal(load({ store: { ...CONFIGURED } }).Backend.on, true);
});

test('configure stores the URL without a trailing slash and the token', () => {
  const { Backend, store, asked } = load({ prompts: ['http://host:8787/', 'secret'] });
  assert.equal(Backend.configure(), true);
  assert.equal(store['inbox-backend-url'], 'http://host:8787');
  assert.equal(store['inbox-token'], 'secret');
  assert.equal(asked[0].def, 'http://localhost:8787');
  assert.equal(Backend.on, true);
});

test('configure offers the stored values as prompt defaults', () => {
  const { Backend, asked } = load({ store: { ...CONFIGURED }, prompts: ['http://b', 'tok'] });
  Backend.configure();
  assert.equal(asked[0].def, 'http://b');
  assert.equal(asked[1].def, 'tok');
});

test('cancelling the URL prompt stores nothing and returns false', () => {
  const { Backend, store, asked } = load({ prompts: [null] });
  assert.equal(Backend.configure(), false);
  assert.deepEqual(store, {});
  assert.equal(asked.length, 1);
});

test('cancelling the token prompt does not store the URL either', () => {
  const { Backend, store } = load({ prompts: ['http://b', ''] });
  assert.equal(Backend.configure(), false);
  assert.deepEqual(store, {});
});

test('call sends the bearer token and JSON content type, merging caller headers', async () => {
  const { Backend, calls } = load({ store: { ...CONFIGURED }, fetchImpl: () => ok({ a: 1 }) });
  const out = await Backend.call('/api/x', { method: 'POST', headers: { 'x-extra': '1' } });
  assert.deepEqual(out, { a: 1 });
  assert.equal(calls[0].url, 'http://b/api/x');
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual({ ...calls[0].opts.headers }, {
    'x-extra': '1', Authorization: 'Bearer tok', 'content-type': 'application/json',
  });
});

test('call rejects with the path and status on a non-2xx response', async () => {
  const { Backend } = load({ store: { ...CONFIGURED }, fetchImpl: () => fail(401) });
  await assert.rejects(Backend.call('/api/threads'), { message: 'backend /api/threads -> 401' });
});

test('sync maps threads and reminders to the local shape', async () => {
  const { Backend } = load({
    store: { ...CONFIGURED },
    fetchImpl: (url) => {
      if (url.endsWith('/api/threads')) return ok({ threads: [{ id: 't1', from: 'a@x', subject: 'S', snippet: 'sn' }] });
      if (url.endsWith('/api/reminders')) return ok({ reminders: [{ id: 'r1', subject: 'Call', done: 1 }] });
      return ok({ assists: [], bundle: null });
    },
  });
  const state = { threads: [{ id: 'old' }] };
  await Backend.sync(state);
  assert.equal(state.threads.length, 2);
  const [mail, rem] = state.threads;
  assert.deepEqual(
    { id: mail.id, kind: mail.kind, from: mail.from, subject: mail.subject, snippet: mail.snippet },
    { id: 't1', kind: 'mail', from: 'a@x', subject: 'S', snippet: 'sn' },
  );
  assert.equal(mail.assist, null);
  assert.equal(mail.bundleId, null);
  assert.equal(mail.pinned, false);
  assert.equal(mail.done, false);
  assert.equal(mail.snoozedUntil, 0);
  assert.equal(rem.kind, 'reminder');
  assert.equal(rem.snippet, 'Reminder');
  assert.equal(rem.from, '');
  assert.equal(rem.done, true);
});

test('sync joins assist texts and takes the bundle from /api/enrich', async () => {
  const { Backend, calls } = load({
    store: { ...CONFIGURED },
    fetchImpl: (url) => {
      if (url.endsWith('/api/threads')) return ok({ threads: [{ id: 't1', subject: 'Flight' }] });
      if (url.endsWith('/api/reminders')) return ok({ reminders: [] });
      return ok({ assists: [{ text: 'Flight UA1' }, { text: 'Track 1Z9' }], bundle: 'travel' });
    },
  });
  const state = { threads: [] };
  await Backend.sync(state);
  assert.equal(state.threads[0].assist, 'Flight UA1 · Track 1Z9');
  assert.equal(state.threads[0].bundleId, 'travel');
  const enrich = calls.find((c) => c.url.endsWith('/api/enrich'));
  assert.equal(enrich.opts.method, 'POST');
  assert.equal(enrich.body.id, 't1');
});

test('sync tolerates a failing /api/reminders by treating it as empty', async () => {
  const { Backend } = load({
    store: { ...CONFIGURED },
    fetchImpl: (url) => {
      if (url.endsWith('/api/threads')) return ok({ threads: [{ id: 't1' }] });
      if (url.endsWith('/api/reminders')) return fail(500);
      return ok({});
    },
  });
  const state = { threads: [] };
  await Backend.sync(state);
  assert.deepEqual(state.threads.map((t) => t.id), ['t1']);
});

test('sync keeps a thread when its /api/enrich call fails', async () => {
  const { Backend } = load({
    store: { ...CONFIGURED },
    fetchImpl: (url) => {
      if (url.endsWith('/api/threads')) return ok({ threads: [{ id: 't1' }] });
      if (url.endsWith('/api/reminders')) return ok({});
      return fail(502);
    },
  });
  const state = { threads: [] };
  await Backend.sync(state);
  assert.equal(state.threads.length, 1);
  assert.equal(state.threads[0].assist, null);
});

test('sync enriches only the first 25 threads', async () => {
  const threads = Array.from({ length: 30 }, (_, i) => ({ id: 't' + i }));
  const { Backend, calls } = load({
    store: { ...CONFIGURED },
    fetchImpl: (url) => (url.endsWith('/api/threads') ? ok({ threads }) : ok({ reminders: [], assists: [] })),
  });
  const state = { threads: [] };
  await Backend.sync(state);
  assert.equal(state.threads.length, 30);
  assert.equal(calls.filter((c) => c.url.endsWith('/api/enrich')).length, 25);
});

test('sync rejects, and leaves state alone, when /api/threads fails', async () => {
  const { Backend } = load({ store: { ...CONFIGURED }, fetchImpl: () => fail(401) });
  const state = { threads: [{ id: 'keep' }] };
  await assert.rejects(Backend.sync(state), /\/api\/threads -> 401/);
  assert.deepEqual(state.threads, [{ id: 'keep' }]);
});

test('mirror makes no request while the backend is not configured', () => {
  const { Backend, calls } = load({ fetchImpl: () => ok({}) });
  Backend.mirror('/api/done', { id: 't1' });
  assert.equal(calls.length, 0);
});

test('mirror POSTs the payload when configured and swallows failures', async () => {
  const { Backend, calls } = load({ store: { ...CONFIGURED }, fetchImpl: () => fail(500) });
  assert.doesNotThrow(() => Backend.mirror('/api/pin', { id: 't1', pinned: true }));
  await new Promise((r) => setImmediate(r));
  assert.equal(calls[0].url, 'http://b/api/pin');
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual(calls[0].body, { id: 't1', pinned: true });
});
