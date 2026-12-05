// End-to-end checks of src/index.mjs: the HTTP routes, the Bearer-token gate,
// and the status codes returned for bad input and upstream failures. The server
// runs as a child process with fetch stubbed (test/fixtures/stub-fetch.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'src', 'index.mjs');
const stub = path.join(here, 'fixtures', 'stub-fetch.mjs');
const AUTH = { Authorization: 'Bearer tok-123' };

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function startServer(extraEnv = {}, seedDb = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-server-'));
  const logFile = path.join(dir, 'upstream.log');
  const dbFile = path.join(dir, 'snooze.json');
  fs.writeFileSync(logFile, '');
  if (seedDb) fs.writeFileSync(dbFile, JSON.stringify(seedDb));
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', stub, entry], {
    env: { ...process.env, PORT: String(port), SNOOZE_DB: dbFile, STUB_LOG: logFile, ...extraEnv },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`server exited early (${code})`)));
    child.stdout.on('data', (d) => { if (String(d).includes('phase-1')) resolve(); });
  });
  child.removeAllListeners('exit');
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    dbFile,
    upstream: () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    async req(method, route, { headers = {}, body } = {}) {
      const res = await fetch(base + route, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      });
      return { status: res.status, json: await res.json() };
    },
    async stop() {
      child.kill();
      await new Promise((r) => child.once('close', r));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('GET /health answers without a token', async () => {
  const s = await startServer();
  try {
    const r = await s.req('GET', '/health');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, phase: 1 });
  } finally { await s.stop(); }
});

test('without a Bearer token every API route serves local mode and calls nothing upstream', async () => {
  const s = await startServer();
  try {
    for (const [method, route] of [['GET', '/api/threads'], ['POST', '/api/done'], ['GET', '/nope']]) {
      const r = await s.req(method, route, { body: method === 'POST' ? { id: 't1' } : undefined });
      assert.equal(r.status, 200, `${method} ${route}`);
      assert.equal(r.json.local, true);
    }
    // A non-Bearer scheme is not a token either.
    const basic = await s.req('GET', '/api/threads', { headers: { Authorization: 'Basic abc' } });
    assert.equal(basic.json.local, true);
    assert.deepEqual(s.upstream(), []);
  } finally { await s.stop(); }
});

test('unknown routes with a token are 404', async () => {
  const s = await startServer();
  try {
    const r = await s.req('GET', '/api/nothing', { headers: AUTH });
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, { error: 'not found' });
    // Right path, wrong method.
    const wrong = await s.req('GET', '/api/done', { headers: AUTH });
    assert.equal(wrong.status, 404);
  } finally { await s.stop(); }
});

test('GET /api/threads lists the inbox as summaries, forwarding the caller token', async () => {
  const s = await startServer();
  try {
    const r = await s.req('GET', '/api/threads', { headers: AUTH });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, {
      threads: [{ id: 't1', from: 'a@example.com', subject: 'Hi', snippet: 'hello there' }],
    });
    const calls = s.upstream();
    assert.ok(calls.length >= 2);
    assert.ok(calls.every((c) => c.auth === 'Bearer tok-123'));
  } finally { await s.stop(); }
});

test('POST /api/done archives the thread by removing INBOX', async () => {
  const s = await startServer();
  try {
    const r = await s.req('POST', '/api/done', { headers: AUTH, body: { id: 'abc_1' } });
    assert.deepEqual(r, { status: 200, json: { ok: true } });
    const [call] = s.upstream();
    assert.match(call.url, /\/threads\/abc_1\/modify$/);
    assert.equal(call.method, 'POST');
    assert.deepEqual(call.body, { removeLabelIds: ['INBOX'] });
  } finally { await s.stop(); }
});

test('POST /api/pin creates the label then adds or removes it', async () => {
  const s = await startServer();
  try {
    assert.equal((await s.req('POST', '/api/pin', { headers: AUTH, body: { id: 't1', pinned: true } })).status, 200);
    assert.equal((await s.req('POST', '/api/pin', { headers: AUTH, body: { id: 't1', pinned: false } })).status, 200);
    const calls = s.upstream();
    assert.ok(calls.some((c) => c.url.endsWith('/labels/create')), 'label created when missing');
    const modifies = calls.filter((c) => c.url.endsWith('/modify')).map((c) => c.body);
    assert.deepEqual(modifies, [
      { addLabelIds: ['INBOX_PINNED'] },
      { removeLabelIds: ['INBOX_PINNED'] },
    ]);
  } finally { await s.stop(); }
});

test('snooze archives the thread, persists the fire time, and tick returns it to the inbox', async () => {
  const s = await startServer();
  try {
    const past = Date.now() - 1000;
    const r = await s.req('POST', '/api/snooze', { headers: AUTH, body: { id: 't1', fireAt: String(past) } });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(s.dbFile, 'utf8')), { t1: past });
    assert.deepEqual(s.upstream().at(-1).body, { removeLabelIds: ['INBOX'] });

    const tick = await s.req('POST', '/api/tick', { headers: AUTH, body: {} });
    assert.deepEqual(tick, { status: 200, json: { returned: ['t1'], failed: [] } });
    assert.deepEqual(s.upstream().at(-1).body, { addLabelIds: ['INBOX'] });
    assert.deepEqual(JSON.parse(fs.readFileSync(s.dbFile, 'utf8')), {}, 'settled entry leaves the store');
  } finally { await s.stop(); }
});

test('tick keeps a snooze whose unsnooze fails and skips ones not yet due', async () => {
  const past = Date.now() - 1000;
  const future = Date.now() + 3_600_000;
  const s = await startServer({ STUB_FAIL_ID: 'bad' }, { bad: past, ok: past, later: future });
  try {
    const r = await s.req('POST', '/api/tick', { headers: AUTH, body: {} });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { returned: ['ok'], failed: ['bad'] });
    assert.deepEqual(JSON.parse(fs.readFileSync(s.dbFile, 'utf8')), { bad: past, later: future });
  } finally { await s.stop(); }
});

test('malformed or oversized JSON bodies are 400 and 413 and never reach Gmail', async () => {
  const s = await startServer();
  try {
    const bad = await s.req('POST', '/api/done', { headers: AUTH, body: '{not json' });
    assert.deepEqual(bad, { status: 400, json: { error: 'invalid JSON body' } });
    const big = await s.req('POST', '/api/done', { headers: AUTH, body: JSON.stringify({ id: 'x'.repeat(70 * 1024) }) });
    assert.deepEqual(big, { status: 413, json: { error: 'request body too large' } });
    assert.deepEqual(s.upstream(), []);
  } finally { await s.stop(); }
});

test('a thread id that is not a plain token is 400 before any upstream request', async () => {
  const s = await startServer();
  try {
    const r = await s.req('POST', '/api/done', { headers: AUTH, body: { id: '../labels/list' } });
    assert.deepEqual(r, { status: 400, json: { error: 'invalid thread id' } });
    const missing = await s.req('POST', '/api/done', { headers: AUTH, body: {} });
    assert.equal(missing.status, 400);
    assert.deepEqual(s.upstream(), []);
  } finally { await s.stop(); }
});

test('an upstream Gmail failure surfaces as a 500 with the error message', async () => {
  const s = await startServer({ STUB_FAIL_ID: 'bad' });
  try {
    const r = await s.req('POST', '/api/done', { headers: AUTH, body: { id: 'bad' } });
    assert.equal(r.status, 500);
    assert.match(r.json.error, /google api POST .*\/threads\/bad\/modify -> 500/);
  } finally { await s.stop(); }
});

test('POST /api/enrich runs locally and returns assists and a bundle without calling Gmail', async () => {
  const s = await startServer();
  try {
    const r = await s.req('POST', '/api/enrich', { headers: AUTH, body: { subject: 'Your order has shipped', snippet: 'Tracking 1Z999AA10123456784' } });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json.assists));
    assert.ok('bundle' in r.json);
    assert.deepEqual(s.upstream(), []);
  } finally { await s.stop(); }
});
