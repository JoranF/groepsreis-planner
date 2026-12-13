'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3998;
const base = `http://127.0.0.1:${PORT}`;
let proc, dir;
const call = async (method, url, body) => {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
};

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'planner-ai-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dir, AI_MOCK: '1', AI_DAILY_LIMIT: '3', ANTHROPIC_API_KEY: '' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/healthz'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
});
after(() => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

test('AI: importeren, analyseren, vergelijken en daglimiet', async () => {
  assert.equal((await call('GET', '/api/config')).data.aiEnabled, true);
  const t = (await call('POST', '/api/trips', { name: 'AI', participants: ['A', 'B', 'C', 'D', 'E'], wishes: 'zwembad' })).data;
  assert.equal(t.wishes, 'zwembad');
  let r = await call('POST', `/api/trips/${t.id}/options/import`, { url: 'booking.com/hotel/pt/x.html' });
  assert.equal(r.status, 200);
  const o = r.data.options[0];
  assert.equal(o.title, 'Mock Resort');
  assert.equal(o.total_price, 1640);
  assert.deepEqual(o.ai_pros, ['Groot zwembad', 'Veel jongeren']);
  assert.equal(o.ai_facts.pool, 'Gedeeld');

  r = await call('POST', `/api/trips/${t.id}/compare`, {});
  assert.equal(r.status, 400); // maar één optie

  await call('POST', `/api/trips/${t.id}/options`, { title: 'Handmatig', total_price: 1000 });
  r = await call('POST', `/api/trips/${t.id}/options/${o.id}/analyze`, {});
  assert.equal(r.status, 200);
  r = await call('POST', `/api/trips/${t.id}/compare`, {});
  assert.equal(r.status, 200);
  const cmp = r.data.ai_comparison;
  assert.equal(cmp.ranking.length, 2);
  assert.equal(cmp.winner_option_id, o.id);
  assert.ok(Array.isArray(cmp.criteria));

  r = await call('POST', `/api/trips/${t.id}/options/import`, { url: 'https://example.com' });
  assert.equal(r.status, 429); // limiet 3 bereikt
});
