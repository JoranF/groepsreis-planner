'use strict';
// Groepsreis Planner: kleine server zonder externe dependencies.
// Node 22+ (ingebouwde node:sqlite), data in één SQLite-bestand.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const ai = require('./ai');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CREATE_CODE = process.env.CREATE_CODE || ''; // optioneel: code nodig om een nieuwe trip te maken
const AI_DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT || 60); // max AI-acties per trip per dag
const PUBLIC_DIR = path.join(__dirname, 'public');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'planner.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS trips (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  destination TEXT DEFAULT '',
  start_date TEXT DEFAULT '',
  end_date TEXT DEFAULT '',
  budget_pp REAL DEFAULT 0,
  notes TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS participants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  age INTEGER
);
CREATE TABLE IF NOT EXISTS options (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  url TEXT DEFAULT '',
  location TEXT DEFAULT '',
  kind TEXT DEFAULT 'accommodatie',
  total_price REAL DEFAULT 0,
  max_persons INTEGER,
  min_age INTEGER,
  check_in TEXT DEFAULT '',
  check_out TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  status TEXT DEFAULT 'idee',
  created_by INTEGER,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS votes (
  option_id INTEGER NOT NULL REFERENCES options(id) ON DELETE CASCADE,
  participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  value INTEGER NOT NULL,
  PRIMARY KEY (option_id, participant_id)
);
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  amount REAL NOT NULL,
  paid_by INTEGER REFERENCES participants(id) ON DELETE SET NULL,
  split_between TEXT DEFAULT '[]',
  date TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS checklist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  assignee_id INTEGER REFERENCES participants(id) ON DELETE SET NULL,
  due_date TEXT DEFAULT '',
  done INTEGER DEFAULT 0,
  position INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  who TEXT DEFAULT '',
  text TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
`);
// eenvoudige migraties voor bestaande databases
function addCols(table, defs) {
  const have = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  for (const [name, def] of Object.entries(defs)) if (!have.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
}
addCols('trips', { budget_excl_flights: 'INTEGER DEFAULT 0', wishes: "TEXT DEFAULT ''", ai_comparison: 'TEXT', ai_compared_at: 'TEXT' });
addCols('options', { image_url: "TEXT DEFAULT ''", ai_summary: "TEXT DEFAULT ''", ai_pros: 'TEXT', ai_cons: 'TEXT', ai_facts: 'TEXT', ai_price_note: "TEXT DEFAULT ''", ai_confidence: "TEXT DEFAULT ''", ai_updated_at: 'TEXT' });
db.exec(`CREATE TABLE IF NOT EXISTS ai_usage (trip_id TEXT NOT NULL, day TEXT NOT NULL, count INTEGER DEFAULT 0, PRIMARY KEY (trip_id, day))`);

const DEFAULT_CHECKLIST = [
  'Accommodatie kiezen en boeken',
  'Vluchten boeken',
  'Huurauto regelen (let op jonge-bestuurderstoeslag)',
  'Reisverzekering checken / afsluiten',
  'Paspoort / ID geldig?',
  'EHIC-zorgpas meenemen',
  'Aanbetaling verdelen in de groep',
];

const OPTION_STATUSES = ['idee', 'favoriet', 'gekozen', 'geboekt', 'afgevallen'];
const OPTION_KINDS = ['accommodatie', 'vlucht', 'auto', 'activiteit', 'overig'];

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const str = (v, max = 500) => (v == null ? '' : String(v).slice(0, max).trim());
const num = (v) => {
  if (v === '' || v == null) return null;
  const n = Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};
const int = (v) => { const n = num(v); return n == null ? null : Math.round(n); };
const safeUrl = (v) => {
  const s = str(v, 2000);
  if (!s) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    return ['http:', 'https:'].includes(u.protocol) ? u.toString() : '';
  } catch { return ''; }
};
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const newId = () => crypto.randomBytes(12).toString('base64url');

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) { reject(new HttpError(413, 'Te groot')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'Ongeldige JSON')); }
    });
    req.on('error', reject);
  });
}

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function getTrip(id) {
  const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(id);
  if (!trip) throw new HttpError(404, 'Trip niet gevonden');
  return trip;
}
function touch(tripId) { db.prepare("UPDATE trips SET updated_at = datetime('now') WHERE id = ?").run(tripId); }
function log(tripId, who, text) {
  db.prepare('INSERT INTO activity (trip_id, who, text) VALUES (?, ?, ?)').run(tripId, str(who, 60), str(text, 300));
  db.prepare('DELETE FROM activity WHERE trip_id = ? AND id NOT IN (SELECT id FROM activity WHERE trip_id = ? ORDER BY id DESC LIMIT 100)').run(tripId, tripId);
  touch(tripId);
}
function participantInTrip(tripId, pid) {
  if (pid == null || pid === '') return null;
  const p = db.prepare('SELECT * FROM participants WHERE id = ? AND trip_id = ?').get(pid, tripId);
  if (!p) throw new HttpError(400, 'Onbekende deelnemer');
  return p;
}
function rowInTrip(table, tripId, id) {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND trip_id = ?`).get(id, tripId);
  if (!row) throw new HttpError(404, 'Niet gevonden');
  return row;
}
function update(table, id, fields) {
  const keys = Object.keys(fields).filter((k) => fields[k] !== undefined);
  if (!keys.length) return;
  db.prepare(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .run(...keys.map((k) => fields[k]), id);
}
const parseJson = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const pick = (body, map) => {
  const out = {};
  for (const [k, fn] of Object.entries(map)) if (has(body, k)) out[k] = fn(body[k]);
  return out;
};

function fullTrip(id) {
  const trip = getTrip(id);
  const participants = db.prepare('SELECT * FROM participants WHERE trip_id = ? ORDER BY id').all(id);
  const options = db.prepare('SELECT * FROM options WHERE trip_id = ? ORDER BY id').all(id)
    .map((o) => ({ ...o, ai_pros: parseJson(o.ai_pros, []), ai_cons: parseJson(o.ai_cons, []), ai_facts: parseJson(o.ai_facts, null) }));
  const votes = db.prepare('SELECT v.* FROM votes v JOIN options o ON o.id = v.option_id WHERE o.trip_id = ?').all(id);
  const expenses = db.prepare('SELECT * FROM expenses WHERE trip_id = ? ORDER BY date DESC, id DESC').all(id)
    .map((e) => ({ ...e, split_between: JSON.parse(e.split_between || '[]') }));
  const checklist = db.prepare('SELECT * FROM checklist WHERE trip_id = ? ORDER BY done, position, id').all(id);
  const activity = db.prepare('SELECT * FROM activity WHERE trip_id = ? ORDER BY id DESC LIMIT 30').all(id);
  return { ...trip, ai_comparison: parseJson(trip.ai_comparison, null), participants, options, votes, expenses, checklist, activity };
}

const optionFields = {
  title: (v) => str(v, 200),
  url: safeUrl,
  location: (v) => str(v, 200),
  kind: (v) => (OPTION_KINDS.includes(v) ? v : 'overig'),
  total_price: (v) => num(v) ?? 0,
  max_persons: int,
  min_age: int,
  check_in: (v) => str(v, 20),
  check_out: (v) => str(v, 20),
  notes: (v) => str(v, 2000),
  status: (v) => (OPTION_STATUSES.includes(v) ? v : 'idee'),
};
const tripFields = {
  name: (v) => str(v, 120),
  destination: (v) => str(v, 120),
  start_date: (v) => str(v, 20),
  end_date: (v) => str(v, 20),
  budget_pp: (v) => num(v) ?? 0,
  budget_excl_flights: (v) => (v ? 1 : 0),
  wishes: (v) => str(v, 2000),
  notes: (v) => str(v, 4000),
};

// ---------- routes ----------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, re, keys, handler });
};

route('GET', '/api/config', () => ({ needsCreateCode: Boolean(CREATE_CODE), aiEnabled: ai.enabled() }));
route('GET', '/healthz', () => ({ ok: true }));

route('POST', '/api/trips', (p, body) => {
  if (CREATE_CODE && body.create_code !== CREATE_CODE) throw new HttpError(403, 'Onjuiste toegangscode');
  const fields = pick(body, tripFields);
  if (!fields.name) throw new HttpError(400, 'Geef de trip een naam');
  const id = newId();
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO trips (id, name, destination, start_date, end_date, budget_pp, budget_excl_flights, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, fields.name, fields.destination || '', fields.start_date || '', fields.end_date || '', fields.budget_pp || 0, fields.budget_excl_flights || 0, fields.notes || '');
    if (fields.wishes) update('trips', id, { wishes: fields.wishes });
    const names = Array.isArray(body.participants) ? body.participants.map((n) => str(n, 60)).filter(Boolean).slice(0, 50) : [];
    const insP = db.prepare('INSERT INTO participants (trip_id, name) VALUES (?, ?)');
    for (const n of names) insP.run(id, n);
    const insC = db.prepare('INSERT INTO checklist (trip_id, title, position) VALUES (?, ?, ?)');
    DEFAULT_CHECKLIST.forEach((t, i) => insC.run(id, t, i));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  log(id, body.who, 'Trip aangemaakt');
  return fullTrip(id);
});

route('GET', '/api/trips/:id', (p) => fullTrip(p.id));
route('PATCH', '/api/trips/:id', (p, body) => {
  getTrip(p.id);
  const f = pick(body, tripFields);
  if (has(f, 'name') && !f.name) throw new HttpError(400, 'Naam mag niet leeg zijn');
  update('trips', p.id, f);
  log(p.id, body.who, 'Tripgegevens aangepast');
  return fullTrip(p.id);
});
route('DELETE', '/api/trips/:id', (p, body) => {
  const t = getTrip(p.id);
  if (str(body.confirm_name) !== t.name) throw new HttpError(400, 'Typ de naam van de trip om te bevestigen');
  db.prepare('DELETE FROM trips WHERE id = ?').run(p.id);
  return { deleted: true };
});

// deelnemers
route('POST', '/api/trips/:id/participants', (p, body) => {
  getTrip(p.id);
  const name = str(body.name, 60);
  if (!name) throw new HttpError(400, 'Naam is verplicht');
  db.prepare('INSERT INTO participants (trip_id, name, age) VALUES (?, ?, ?)').run(p.id, name, int(body.age));
  log(p.id, body.who, `${name} doet mee`);
  return fullTrip(p.id);
});
route('PATCH', '/api/trips/:id/participants/:pid', (p, body) => {
  rowInTrip('participants', p.id, p.pid);
  const f = pick(body, { name: (v) => str(v, 60), age: int });
  if (has(f, 'name') && !f.name) throw new HttpError(400, 'Naam is verplicht');
  update('participants', p.pid, f);
  touch(p.id);
  return fullTrip(p.id);
});
route('DELETE', '/api/trips/:id/participants/:pid', (p, body) => {
  const row = rowInTrip('participants', p.id, p.pid);
  db.prepare('DELETE FROM participants WHERE id = ?').run(p.pid);
  // haal de deelnemer ook uit kostenverdelingen
  for (const e of db.prepare('SELECT id, split_between FROM expenses WHERE trip_id = ?').all(p.id)) {
    const s = JSON.parse(e.split_between || '[]').filter((x) => x !== Number(p.pid));
    db.prepare('UPDATE expenses SET split_between = ? WHERE id = ?').run(JSON.stringify(s), e.id);
  }
  log(p.id, body.who, `${row.name} verwijderd uit de groep`);
  return fullTrip(p.id);
});

// opties
route('POST', '/api/trips/:id/options', (p, body) => {
  getTrip(p.id);
  const f = pick(body, optionFields);
  if (!f.title) throw new HttpError(400, 'Titel is verplicht');
  const createdBy = body.created_by != null ? participantInTrip(p.id, body.created_by)?.id : null;
  const cols = ['trip_id', 'created_by', ...Object.keys(f)];
  db.prepare(`INSERT INTO options (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(p.id, createdBy, ...Object.values(f));
  log(p.id, body.who, `Optie toegevoegd: ${f.title}`);
  return fullTrip(p.id);
});
route('PATCH', '/api/trips/:id/options/:oid', (p, body) => {
  const row = rowInTrip('options', p.id, p.oid);
  const f = pick(body, optionFields);
  if (has(f, 'title') && !f.title) throw new HttpError(400, 'Titel is verplicht');
  update('options', p.oid, f);
  if (f.status && f.status !== row.status) log(p.id, body.who, `${f.title || row.title} → ${f.status}`);
  else log(p.id, body.who, `Optie aangepast: ${f.title || row.title}`);
  return fullTrip(p.id);
});
route('DELETE', '/api/trips/:id/options/:oid', (p, body) => {
  const row = rowInTrip('options', p.id, p.oid);
  db.prepare('DELETE FROM options WHERE id = ?').run(p.oid);
  log(p.id, body.who, `Optie verwijderd: ${row.title}`);
  return fullTrip(p.id);
});
route('PUT', '/api/trips/:id/options/:oid/vote', (p, body) => {
  rowInTrip('options', p.id, p.oid);
  const part = participantInTrip(p.id, body.participant_id);
  if (!part) throw new HttpError(400, 'Kies eerst wie je bent');
  const value = Math.max(-1, Math.min(1, int(body.value) || 0));
  if (value === 0) db.prepare('DELETE FROM votes WHERE option_id = ? AND participant_id = ?').run(p.oid, part.id);
  else db.prepare('INSERT INTO votes (option_id, participant_id, value) VALUES (?, ?, ?) ON CONFLICT(option_id, participant_id) DO UPDATE SET value = excluded.value')
    .run(p.oid, part.id, value);
  touch(p.id);
  return fullTrip(p.id);
});

// kosten
function expenseFields(tripId, body) {
  const f = pick(body, { description: (v) => str(v, 200), amount: num, date: (v) => str(v, 20) });
  if (has(body, 'paid_by')) f.paid_by = participantInTrip(tripId, body.paid_by)?.id ?? null;
  if (has(body, 'split_between')) {
    const ids = new Set(db.prepare('SELECT id FROM participants WHERE trip_id = ?').all(tripId).map((r) => r.id));
    const list = (Array.isArray(body.split_between) ? body.split_between : []).map(Number).filter((x) => ids.has(x));
    f.split_between = JSON.stringify([...new Set(list)]);
  }
  return f;
}
route('POST', '/api/trips/:id/expenses', (p, body) => {
  getTrip(p.id);
  const f = expenseFields(p.id, body);
  if (!f.description) throw new HttpError(400, 'Omschrijving is verplicht');
  if (!(f.amount > 0)) throw new HttpError(400, 'Bedrag moet groter dan 0 zijn');
  if (!f.paid_by) throw new HttpError(400, 'Kies wie er betaald heeft');
  if (!f.split_between || f.split_between === '[]') throw new HttpError(400, 'Kies tussen wie het verdeeld wordt');
  const cols = ['trip_id', ...Object.keys(f)];
  db.prepare(`INSERT INTO expenses (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(p.id, ...Object.values(f));
  log(p.id, body.who, `Uitgave: ${f.description} (€${f.amount.toFixed(2)})`);
  return fullTrip(p.id);
});
route('PATCH', '/api/trips/:id/expenses/:eid', (p, body) => {
  rowInTrip('expenses', p.id, p.eid);
  const f = expenseFields(p.id, body);
  if (has(f, 'amount') && !(f.amount > 0)) throw new HttpError(400, 'Bedrag moet groter dan 0 zijn');
  update('expenses', p.eid, f);
  touch(p.id);
  return fullTrip(p.id);
});
route('DELETE', '/api/trips/:id/expenses/:eid', (p, body) => {
  const row = rowInTrip('expenses', p.id, p.eid);
  db.prepare('DELETE FROM expenses WHERE id = ?').run(p.eid);
  log(p.id, body.who, `Uitgave verwijderd: ${row.description}`);
  return fullTrip(p.id);
});

// checklist
route('POST', '/api/trips/:id/checklist', (p, body) => {
  getTrip(p.id);
  const title = str(body.title, 200);
  if (!title) throw new HttpError(400, 'Taak is verplicht');
  const max = db.prepare('SELECT COALESCE(MAX(position), 0) AS m FROM checklist WHERE trip_id = ?').get(p.id).m;
  db.prepare('INSERT INTO checklist (trip_id, title, assignee_id, due_date, position) VALUES (?, ?, ?, ?, ?)')
    .run(p.id, title, participantInTrip(p.id, body.assignee_id ?? null)?.id ?? null, str(body.due_date, 20), max + 1);
  touch(p.id);
  return fullTrip(p.id);
});
route('PATCH', '/api/trips/:id/checklist/:cid', (p, body) => {
  const row = rowInTrip('checklist', p.id, p.cid);
  const f = pick(body, { title: (v) => str(v, 200), due_date: (v) => str(v, 20), done: (v) => (v ? 1 : 0) });
  if (has(body, 'assignee_id')) f.assignee_id = participantInTrip(p.id, body.assignee_id ?? null)?.id ?? null;
  update('checklist', p.cid, f);
  if (has(f, 'done') && f.done !== row.done) log(p.id, body.who, `${f.done ? '✓' : '↺'} ${row.title}`);
  else touch(p.id);
  return fullTrip(p.id);
});
route('DELETE', '/api/trips/:id/checklist/:cid', (p) => {
  rowInTrip('checklist', p.id, p.cid);
  db.prepare('DELETE FROM checklist WHERE id = ?').run(p.cid);
  touch(p.id);
  return fullTrip(p.id);
});

// ---------- AI ----------
const aiBusy = new Set();
async function withAi(tripId, key, fn) {
  if (!ai.enabled()) throw new HttpError(503, 'AI staat niet aan op deze server (ANTHROPIC_API_KEY ontbreekt)');
  const day = new Date().toISOString().slice(0, 10);
  const used = db.prepare('SELECT count FROM ai_usage WHERE trip_id = ? AND day = ?').get(tripId, day)?.count || 0;
  if (used >= AI_DAILY_LIMIT) throw new HttpError(429, `Daglimiet van ${AI_DAILY_LIMIT} AI-acties voor deze trip bereikt`);
  const lock = tripId + ':' + key;
  if (aiBusy.has(lock)) throw new HttpError(409, 'Hier is de AI al mee bezig, even geduld');
  aiBusy.add(lock);
  db.prepare('INSERT INTO ai_usage (trip_id, day, count) VALUES (?, ?, 1) ON CONFLICT(trip_id, day) DO UPDATE SET count = count + 1').run(tripId, day);
  try { return await fn(); }
  catch (e) { if (e instanceof ai.AiError) throw new HttpError(502, e.message); throw e; }
  finally { aiBusy.delete(lock); }
}
function aiFields(r) {
  return {
    ai_summary: str(r.summary, 1000),
    ai_pros: JSON.stringify((r.pros || []).map((x) => str(x, 300)).slice(0, 8)),
    ai_cons: JSON.stringify((r.cons || []).map((x) => str(x, 300)).slice(0, 8)),
    ai_facts: JSON.stringify(Object.fromEntries(Object.entries(r.facts || {}).map(([k, v]) => [k, str(v, 300)]))),
    ai_price_note: str(r.price_note, 500),
    ai_confidence: str(r.confidence, 10),
    image_url: safeUrl(r.image_url || ''),
    ai_updated_at: new Date().toISOString(),
  };
}

route('POST', '/api/trips/:id/options/import', async (p, body) => {
  const trip = fullTrip(p.id);
  const url = safeUrl(body.url);
  const text = str(body.text, 8000);
  if (!url && !text) throw new HttpError(400, 'Plak een link of wat tekst');
  const createdBy = body.created_by ? participantInTrip(p.id, body.created_by)?.id : null;
  const r = await withAi(p.id, 'import:' + (url || text.slice(0, 40)), () => ai.extractOption(trip, url, text));
  const f = {
    title: str(r.title, 200) || host(url) || 'Nieuwe optie',
    url,
    location: str(r.location, 200),
    kind: optionFields.kind(r.kind),
    total_price: num(r.total_price) ?? 0,
    max_persons: int(r.max_persons),
    min_age: int(r.min_age),
    notes: '',
    status: 'idee',
    ...aiFields(r),
  };
  const cols = ['trip_id', 'created_by', ...Object.keys(f)];
  db.prepare(`INSERT INTO options (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(p.id, createdBy, ...Object.values(f));
  log(p.id, body.who, `Optie toegevoegd met AI: ${f.title}`);
  return fullTrip(p.id);
});

route('POST', '/api/trips/:id/options/:oid/analyze', async (p, body) => {
  const row = rowInTrip('options', p.id, p.oid);
  const trip = fullTrip(p.id);
  const r = await withAi(p.id, 'opt:' + p.oid, () => ai.extractOption(trip, row.url, [row.title, row.location, row.notes].filter(Boolean).join('\n')));
  const f = aiFields(r);
  // vul alleen lege velden aan; handmatige invoer gaat voor
  if (!row.location && r.location) f.location = str(r.location, 200);
  if (!row.total_price && num(r.total_price)) f.total_price = num(r.total_price);
  if (row.max_persons == null && int(r.max_persons) != null) f.max_persons = int(r.max_persons);
  if (row.min_age == null && int(r.min_age) != null) f.min_age = int(r.min_age);
  if (!f.image_url) delete f.image_url;
  update('options', p.oid, f);
  log(p.id, body.who, `AI-analyse bijgewerkt: ${row.title}`);
  return fullTrip(p.id);
});

route('POST', '/api/trips/:id/compare', async (p, body) => {
  const trip = fullTrip(p.id);
  const ids = Array.isArray(body.option_ids) ? new Set(body.option_ids.map(Number)) : null;
  const rows = db.prepare("SELECT * FROM options WHERE trip_id = ? AND status != 'afgevallen' ORDER BY id").all(p.id)
    .filter((o) => !ids || ids.has(o.id));
  if (rows.length < 2) throw new HttpError(400, 'Kies minstens twee opties om te vergelijken');
  if (rows.length > 15) throw new HttpError(400, 'Maximaal 15 opties tegelijk vergelijken');
  const votes = db.prepare('SELECT option_id, value FROM votes WHERE option_id IN (SELECT id FROM options WHERE trip_id = ?)').all(p.id);
  for (const o of rows) {
    o.up = votes.filter((v) => v.option_id === o.id && v.value > 0).length;
    o.down = votes.filter((v) => v.option_id === o.id && v.value < 0).length;
  }
  const r = await withAi(p.id, 'compare', () => ai.compareOptions(trip, rows));
  const valid = new Set(rows.map((o) => o.id));
  r.ranking = (r.ranking || []).filter((x) => valid.has(x.option_id)).sort((a, b) => b.score - a.score);
  r.best_for = (r.best_for || []).filter((x) => valid.has(x.option_id));
  if (!valid.has(r.winner_option_id)) r.winner_option_id = r.ranking[0]?.option_id ?? null;
  r.option_ids = rows.map((o) => o.id);
  r.criteria = ai.CRITERIA;
  db.prepare("UPDATE trips SET ai_comparison = ?, ai_compared_at = datetime('now') WHERE id = ?").run(JSON.stringify(r), p.id);
  log(p.id, body.who, `AI-vergelijking gemaakt (${rows.length} opties)`);
  return fullTrip(p.id);
});

// ---------- static ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
function serveStatic(req, res, pathname) {
  let file = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html'); // SPA fallback
  const ext = path.extname(file);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  try {
    if (pathname.startsWith('/api/') || pathname === '/healthz') {
      const r = routes.find((x) => x.method === req.method && x.re.test(pathname));
      if (!r) throw new HttpError(404, 'Onbekende route');
      const m = pathname.match(r.re);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readBody(req) : {};
      return send(res, 200, await r.handler(params, body, req));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Niet toegestaan');
    serveStatic(req, res, pathname);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    send(res, status, { error: status === 500 ? 'Er ging iets mis op de server' : e.message });
  }
});

server.listen(PORT, () => console.log(`Groepsreis Planner draait op http://localhost:${PORT}`));
const shutdown = () => { server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 3000).unref(); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
