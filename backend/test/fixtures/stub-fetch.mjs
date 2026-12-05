// Preloaded into the server child process (node --import) so no request ever
// leaves the machine. Every upstream call is appended to $STUB_LOG as JSON and
// answered from a small canned Gmail; a thread id listed in $STUB_FAIL_ID gets
// a 500 on modify.
import fs from 'node:fs';

const log = process.env.STUB_LOG;
const failId = process.env.STUB_FAIL_ID;

const reply = (status, obj) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => obj,
});

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  fs.appendFileSync(log, JSON.stringify({
    url: u,
    method: init.method ?? 'GET',
    auth: init.headers?.Authorization ?? null,
    body: init.body ? JSON.parse(init.body) : null,
  }) + '\n');
  if (u.endsWith('/labels/list')) return reply(200, { labels: [] });
  if (u.endsWith('/labels/create')) return reply(200, { id: 'Label_1' });
  if (u.includes('/threads/list')) return reply(200, { threads: [{ id: 't1' }] });
  if (u.includes('/threads/get')) {
    return reply(200, {
      id: 't1',
      snippet: 'hello there',
      messages: [{ payload: { headers: [
        { name: 'From', value: 'a@example.com' },
        { name: 'Subject', value: 'Hi' },
      ] } }],
    });
  }
  if (u.endsWith('/modify')) {
    if (failId && u.includes(`/threads/${failId}/`)) return reply(500, {});
    return reply(200, {});
  }
  return reply(404, {});
};
