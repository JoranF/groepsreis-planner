'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3999;
const base = `http://127.0.0.1:${PORT}`;
let proc, dir;

async function call(method, url, body) {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dir }, stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { await fetch(base + '/healthz'); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('server start niet');
});
after(() => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

test('volledige flow: trip, opties, stemmen, uitgaven, checklist', async () => {
  let r = await call('POST', '/api/trips', { name: 'Neven 2027', destination: 'Portugal', budget_pp: '400', participants: ['A', 'B', 'C', 'D', 'E'] });
  assert.equal(r.status, 200);
  const t = r.data;
  assert.equal(t.participants.length, 5);
  assert.ok(t.checklist.length >= 5);
  assert.ok(t.id.length >= 16);
  const [a, b] = t.participants;

  r = await call('POST', `/api/trips/${t.id}/options`, { title: 'Huisje', url: 'booking.com/x', total_price: '1.500,50'.replace('.', ''), max_persons: 4, min_age: 25 });
  assert.equal(r.status, 200);
  const o = r.data.options[0];
  assert.equal(o.url, 'https://booking.com/x');
  assert.equal(o.total_price, 1500.5);

  r = await call('POST', `/api/trips/${t.id}/options`, { title: 'Evil', url: 'javascript:alert(1)' });
  assert.equal(r.data.options[1].url.startsWith('https://') || r.data.options[1].url === '', true);

  r = await call('PUT', `/api/trips/${t.id}/options/${o.id}/vote`, { participant_id: a.id, value: 1 });
  assert.equal(r.data.votes.length, 1);
  r = await call('PUT', `/api/trips/${t.id}/options/${o.id}/vote`, { participant_id: a.id, value: -1 });
  assert.equal(r.data.votes[0].value, -1);
  r = await call('PUT', `/api/trips/${t.id}/options/${o.id}/vote`, { participant_id: a.id, value: 0 });
  assert.equal(r.data.votes.length, 0);

  r = await call('PATCH', `/api/trips/${t.id}/options/${o.id}`, { status: 'geboekt' });
  assert.equal(r.data.options.find((x) => x.id === o.id).status, 'geboekt');

  r = await call('POST', `/api/trips/${t.id}/expenses`, { description: 'Aanbetaling', amount: '100', paid_by: a.id, split_between: [a.id, b.id] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.expenses[0].split_between, [a.id, b.id]);

  r = await call('POST', `/api/trips/${t.id}/expenses`, { description: 'X', amount: '-5', paid_by: a.id, split_between: [a.id] });
  assert.equal(r.status, 400);

  const item = r.data.error && (await call('GET', `/api/trips/${t.id}`)).data.checklist[0];
  r = await call('PATCH', `/api/trips/${t.id}/checklist/${item.id}`, { done: true, assignee_id: b.id });
  assert.equal(r.data.checklist.find((x) => x.id === item.id).done, 1);
  r = await call('PATCH', `/api/trips/${t.id}/checklist/${item.id}`, { assignee_id: '' });
  assert.equal(r.status, 200);

  r = await call('DELETE', `/api/trips/${t.id}/participants/${b.id}`, {});
  assert.deepEqual(r.data.expenses[0].split_between, [a.id]);

  r = await call('DELETE', `/api/trips/${t.id}`, { confirm_name: 'fout' });
  assert.equal(r.status, 400);
  r = await call('DELETE', `/api/trips/${t.id}`, { confirm_name: 'Neven 2027' });
  assert.equal(r.data.deleted, true);
  r = await call('GET', `/api/trips/${t.id}`);
  assert.equal(r.status, 404);
});

test('kan geen data van andere trip aanpassen', async () => {
  const t1 = (await call('POST', '/api/trips', { name: 'T1', participants: ['A'] })).data;
  const t2 = (await call('POST', '/api/trips', { name: 'T2', participants: ['B'] })).data;
  const r = await call('PATCH', `/api/trips/${t2.id}/checklist/${t1.checklist[0].id}`, { done: true });
  assert.equal(r.status, 404);
  const v = await call('POST', `/api/trips/${t2.id}/expenses`, { description: 'x', amount: 5, paid_by: t1.participants[0].id, split_between: [t2.participants[0].id] });
  assert.equal(v.status, 400);
});

test('SPA fallback en static', async () => {
  const res = await fetch(base + '/t/abc');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Groepsreis Planner/);
  const trav = await fetch(base + '/../server.js');
  assert.ok(!(await trav.text()).includes('DatabaseSync'));
});
