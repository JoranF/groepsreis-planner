'use strict';
/* Groepsreis Planner – frontend (vanilla JS, geen build-stap) */

const $ = (sel, el = document) => el.querySelector(sel);
const app = $('#app');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eur = (n, d = 0) => { const v = Number(n || 0); return (v < 0 ? '-' : '') + '€' + Math.abs(v).toLocaleString('nl-NL', { minimumFractionDigits: d, maximumFractionDigits: d }); };
const fmtDate = (s) => (s ? new Date(s + 'T12:00:00').toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const nights = (a, b) => (a && b ? Math.round((new Date(b) - new Date(a)) / 864e5) : null);
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

const STATUSES = {
  idee: { label: 'Idee', cls: 'st-idee' },
  favoriet: { label: 'Favoriet', cls: 'st-fav' },
  gekozen: { label: 'Gekozen', cls: 'st-gekozen' },
  geboekt: { label: 'Geboekt', cls: 'st-geboekt' },
  afgevallen: { label: 'Afgevallen', cls: 'st-af' },
};
const KINDS = { accommodatie: '🏠 Verblijf', vlucht: '✈️ Vlucht', auto: '🚗 Auto', activiteit: '🏄 Activiteit', overig: '📦 Overig' };
const TABS = [
  ['overzicht', 'Overzicht'], ['opties', 'Opties'], ['vergelijk', 'Vergelijken'], ['budget', 'Budget'], ['checklist', 'Checklist'], ['groep', 'Groep'],
];

const state = { trip: null, tab: 'overzicht', filterKind: 'alle', sort: 'score', showAfgevallen: false, config: {} };

// ---------- opslag in de browser ----------
const store = {
  get recent() { try { return JSON.parse(localStorage.getItem('recentTrips') || '[]'); } catch { return []; } },
  addRecent(t) {
    const list = this.recent.filter((x) => x.id !== t.id);
    list.unshift({ id: t.id, name: t.name, destination: t.destination, start_date: t.start_date });
    localStorage.setItem('recentTrips', JSON.stringify(list.slice(0, 20)));
  },
  removeRecent(id) { localStorage.setItem('recentTrips', JSON.stringify(this.recent.filter((x) => x.id !== id))); },
  me(tripId) { const v = localStorage.getItem('me:' + tripId); return v ? Number(v) : null; },
  setMe(tripId, pid) { pid ? localStorage.setItem('me:' + tripId, pid) : localStorage.removeItem('me:' + tripId); },
};

// ---------- API ----------
async function api(method, url, body) {
  const t = state.trip;
  const me = t && t.participants.find((p) => p.id === store.me(t.id));
  const payload = body ? { ...body, who: me ? me.name : '' } : undefined;
  const res = await fetch(url, {
    method, headers: payload ? { 'Content-Type': 'application/json' } : {}, body: payload ? JSON.stringify(payload) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Er ging iets mis');
  return data;
}
async function mutate(method, sub, body) {
  try {
    const data = await api(method, `/api/trips/${state.trip.id}${sub}`, body || {});
    if (data.deleted) return data;
    state.trip = data;
    render();
    return data;
  } catch (e) { toast(e.message, true); throw e; }
}

function toast(msg, isErr = false) {
  const el = $('#toast');
  el.textContent = msg; el.className = isErr ? 'err' : ''; el.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, 2800);
}

// ---------- berekeningen ----------
function calc(trip) {
  const n = trip.participants.length || 1;
  const ages = trip.participants.map((p) => p.age).filter((a) => a != null);
  const youngest = ages.length ? Math.min(...ages) : null;
  const votesBy = {};
  for (const v of trip.votes) (votesBy[v.option_id] ||= []).push(v);
  const options = trip.options.map((o) => {
    const vs = votesBy[o.id] || [];
    const score = vs.reduce((s, v) => s + v.value, 0);
    const pp = o.total_price ? o.total_price / n : 0;
    const warnings = [];
    if (o.max_persons && o.max_persons < trip.participants.length) warnings.push(`Max ${o.max_persons} personen, jullie zijn met ${trip.participants.length}`);
    if (o.min_age && youngest != null && youngest < o.min_age) warnings.push(`Minimumleeftijd ${o.min_age}+, jongste is ${youngest}`);
    if (o.kind === 'accommodatie' && trip.budget_pp && pp > trip.budget_pp) warnings.push(`Boven budget (${eur(pp)} p.p.)`);
    return { ...o, votes: vs, score, pp, warnings };
  });
  const committed = options.filter((o) => o.status === 'gekozen' || o.status === 'geboekt');
  const committedPP = committed.reduce((s, o) => s + o.pp, 0);
  // wat telt mee voor het budget (optioneel zonder vluchten)
  const budgetPP = committed.filter((o) => !(trip.budget_excl_flights && o.kind === 'vlucht')).reduce((s, o) => s + o.pp, 0);
  // saldo's
  const bal = Object.fromEntries(trip.participants.map((p) => [p.id, 0]));
  let spent = 0;
  for (const e of trip.expenses) {
    const split = e.split_between.filter((id) => id in bal);
    if (!split.length) continue;
    spent += e.amount;
    if (e.paid_by in bal) bal[e.paid_by] += e.amount;
    const share = e.amount / split.length;
    for (const id of split) bal[id] -= share;
  }
  return { n, youngest, options, committed, committedPP, budgetPP, bal, spent, settle: settleUp(bal) };
}
function settleUp(bal) {
  const debt = [], cred = [];
  for (const [id, v] of Object.entries(bal)) {
    const r = Math.round(v * 100) / 100;
    if (r < -0.009) debt.push({ id: Number(id), v: -r }); else if (r > 0.009) cred.push({ id: Number(id), v: r });
  }
  debt.sort((a, b) => b.v - a.v); cred.sort((a, b) => b.v - a.v);
  const out = [];
  let i = 0, j = 0;
  while (i < debt.length && j < cred.length) {
    const x = Math.min(debt[i].v, cred[j].v);
    out.push({ from: debt[i].id, to: cred[j].id, amount: x });
    debt[i].v -= x; cred[j].v -= x;
    if (debt[i].v < 0.01) i++;
    if (cred[j].v < 0.01) j++;
  }
  return out;
}
const pname = (trip, id) => trip.participants.find((p) => p.id === id)?.name || 'onbekend';

// ---------- routing ----------
function route() {
  const m = location.pathname.match(/^\/t\/([\w-]+)/);
  if (m) loadTrip(m[1]); else renderHome();
}
function go(url) { history.pushState({}, '', url); route(); }
window.addEventListener('popstate', route);
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (a && !e.metaKey && !e.ctrlKey) { e.preventDefault(); go(a.getAttribute('href')); }
});

// ---------- home ----------
async function renderHome() {
  state.trip = null; stopPolling();
  document.title = 'Groepsreis Planner';
  $('#topbar-right').innerHTML = '';
  try { state.config = await (await fetch('/api/config')).json(); } catch { /* ignore */ }
  const recent = store.recent;
  app.innerHTML = `
  <section class="hero">
    <h1>Plan je groepsreis samen</h1>
    <p>Verzamel opties, stem met de groep, houd het budget in de gaten en vink af wat geregeld is. Deel één link en iedereen kan meedoen, zonder account.</p>
  </section>
  <div class="grid2">
    <section class="card">
      <h2>Nieuwe trip</h2>
      <form id="create-trip" class="form">
        <label>Naam van de trip<input name="name" required maxlength="120" placeholder="Zomer 2027 met de neven"></label>
        <label>Bestemming<input name="destination" maxlength="120" placeholder="Portugal, Corralejo, nog open…"></label>
        <div class="row">
          <label>Van<input type="date" name="start_date"></label>
          <label>Tot<input type="date" name="end_date"></label>
        </div>
        <label>Budget per persoon (€)<input name="budget_pp" inputmode="decimal" placeholder="400"></label>
        <label class="check"><input type="checkbox" name="budget_excl_flights" value="1"> Budget is zonder vluchten</label>
        <label>Wie gaan er mee? <small>(namen, gescheiden door komma's)</small>
          <input name="participants" placeholder="Joran, Daan, Sem, Luuk, Bram"></label>
        ${state.config.needsCreateCode ? '<label>Toegangscode<input name="create_code" required autocomplete="off"></label>' : ''}
        <button class="btn primary">Trip aanmaken</button>
      </form>
    </section>
    <section class="card">
      <h2>Jouw trips</h2>
      ${recent.length ? `<ul class="triplist">${recent.map((t) => `
        <li><a href="/t/${esc(t.id)}" data-link><strong>${esc(t.name)}</strong>
          <span class="muted">${esc([t.destination, fmtDate(t.start_date)].filter(Boolean).join(' · '))}</span></a>
          <button class="icon-btn" data-forget="${esc(t.id)}" title="Uit lijst halen" aria-label="Uit lijst halen">✕</button></li>`).join('')}</ul>`
        : '<p class="muted">Nog geen trips op dit apparaat. Maak er een aan of open een gedeelde link.</p>'}
      <h3>Hoe werkt het?</h3>
      <ol class="steps">
        <li>Maak een trip en deel de link in de groepsapp.</li>
        <li>Iedereen kiest zijn naam en zet opties erin (Booking, Airbnb, vluchten…).</li>
        <li>Stem 👍/👎, zet de winnaar op <em>Gekozen</em> en daarna <em>Geboekt</em>.</li>
        <li>Houd uitgaven bij; de app rekent uit wie wie moet terugbetalen.</li>
      </ol>
    </section>
  </div>`;
  $('#create-trip').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    f.budget_excl_flights = Boolean(f.budget_excl_flights);
    f.participants = (f.participants || '').split(',').map((s) => s.trim()).filter(Boolean);
    try {
      const trip = await api('POST', '/api/trips', f);
      store.addRecent(trip);
      go('/t/' + trip.id);
      setTimeout(() => toast('Trip aangemaakt! Deel de link met de groep.'), 300);
    } catch (err) { toast(err.message, true); }
  });
  app.querySelectorAll('[data-forget]').forEach((b) => b.addEventListener('click', () => { store.removeRecent(b.dataset.forget); renderHome(); }));
}

// ---------- trip ----------
async function loadTrip(id) {
  const first = !state.trip || state.trip.id !== id;
  if (first) app.innerHTML = '<p class="muted center pad">Trip laden…</p>';
  try {
    const [trip, config] = await Promise.all([api('GET', '/api/trips/' + id), fetch('/api/config').then((r) => r.json()).catch(() => ({}))]);
    state.trip = trip; state.config = config;
    store.addRecent(state.trip);
    const hashTab = location.hash.slice(1);
    if (TABS.some(([k]) => k === hashTab)) state.tab = hashTab;
    render();
    startPolling();
  } catch (e) {
    app.innerHTML = `<section class="card center pad"><h2>Trip niet gevonden</h2><p class="muted">${esc(e.message)}. Klopt de link?</p><a class="btn" href="/" data-link>Naar start</a></section>`;
  }
}

let pollTimer = null;
function startPolling() {
  stopPolling();
  pollTimer = setInterval(async () => {
    if (!state.trip || document.hidden) return;
    const active = document.activeElement;
    if ($('#modal').open || (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) && active.value)) return;
    try {
      const t = await api('GET', '/api/trips/' + state.trip.id);
      if (t.updated_at !== state.trip.updated_at) { state.trip = t; render(); }
    } catch { /* stil */ }
  }, 8000);
}
function stopPolling() { clearInterval(pollTimer); }

function render() {
  const t = state.trip;
  if (!t) return;
  document.title = t.name + ' · Groepsreis Planner';
  const c = calc(t);
  const meId = store.me(t.id);
  const me = t.participants.find((p) => p.id === meId);
  $('#topbar-right').innerHTML = `
    <label class="whoami">Jij bent
      <select id="me-select"><option value="">— kies —</option>${t.participants.map((p) => `<option value="${p.id}" ${p.id === meId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
    </label>`;
  $('#me-select').onchange = (e) => { store.setMe(t.id, e.target.value); render(); };

  const n = nights(t.start_date, t.end_date);
  const daysTo = t.start_date ? Math.ceil((new Date(t.start_date + 'T00:00:00') - new Date()) / 864e5) : null;
  const scroll = window.scrollY;
  app.innerHTML = `
  <section class="trip-head">
    <div>
      <h1>${esc(t.name)}</h1>
      <p class="muted">${esc([t.destination, t.start_date && `${fmtDate(t.start_date)} – ${fmtDate(t.end_date)}`, n && `${n} nachten`, `${t.participants.length} personen`].filter(Boolean).join(' · '))}</p>
    </div>
    <div class="head-actions">
      <button class="btn" id="share">🔗 Deel link</button>
    </div>
  </section>
  ${!me && t.participants.length ? `<div class="banner">👋 Kies rechtsboven wie je bent, dan kun je stemmen en zie je wat jij moet regelen.</div>` : ''}
  ${!t.participants.length ? `<div class="banner">Voeg eerst de groep toe bij <a href="#groep" data-tab="groep">Groep</a>.</div>` : ''}
  <nav class="tabs" role="tablist">${TABS.map(([k, l]) => `<button role="tab" data-tab="${k}" class="${state.tab === k ? 'active' : ''}" aria-selected="${state.tab === k}">${l}${k === 'opties' ? ` <span class="pill">${t.options.length}</span>` : ''}</button>`).join('')}</nav>
  <div id="tab">${({ overzicht: tabOverview, opties: tabOptions, vergelijk: tabCompare, budget: tabBudget, checklist: tabChecklist, groep: tabGroup })[state.tab](t, c, me, { n, daysTo })}</div>`;
  window.scrollTo(0, scroll);
  bindTrip();
}

// --- overzicht
function tabOverview(t, c, me, { daysTo }) {
  const done = t.checklist.filter((x) => x.done).length;
  const acc = c.options.filter((o) => o.kind === 'accommodatie' && o.status !== 'afgevallen');
  const chosenAcc = c.options.find((o) => o.kind === 'accommodatie' && (o.status === 'geboekt' || o.status === 'gekozen'));
  const top = [...acc].sort((a, b) => b.score - a.score || a.pp - b.pp)[0];
  const myTasks = me ? t.checklist.filter((x) => !x.done && x.assignee_id === me.id) : [];
  const pct = t.budget_pp ? Math.min(100, Math.round((c.budgetPP / t.budget_pp) * 100)) : 0;
  return `
  <div class="stats">
    <div class="stat"><span class="stat-label">Vertrek</span><span class="stat-val">${daysTo == null ? '—' : daysTo > 0 ? `over ${daysTo} dagen` : daysTo === 0 ? 'vandaag!' : 'geweest'}</span></div>
    <div class="stat"><span class="stat-label">Vastgelegd p.p.${t.budget_excl_flights ? ' (excl. vlucht)' : ''}</span><span class="stat-val">${eur(c.budgetPP)}${t.budget_pp ? ` <small>/ ${eur(t.budget_pp)}</small>` : ''}</span>
      ${t.budget_pp ? `<div class="bar"><span style="width:${pct}%" class="${c.budgetPP > t.budget_pp ? 'over' : ''}"></span></div>` : ''}</div>
    <div class="stat"><span class="stat-label">Checklist</span><span class="stat-val">${done}/${t.checklist.length}</span>
      <div class="bar"><span style="width:${t.checklist.length ? (done / t.checklist.length) * 100 : 0}%"></span></div></div>
    <div class="stat"><span class="stat-label">Opties</span><span class="stat-val">${acc.length} verblijven</span></div>
  </div>
  <div class="grid2">
    <section class="card">
      <h2>Verblijf</h2>
      ${chosenAcc ? `<p><span class="badge ${STATUSES[chosenAcc.status].cls}">${STATUSES[chosenAcc.status].label}</span></p>${optionMini(chosenAcc)}`
        : top ? `<p class="muted">Nog niets gekozen. Huidige favoriet van de groep:</p>${optionMini(top)}`
        : `<p class="muted">Nog geen opties. <a href="#opties" data-tab="opties">Voeg de eerste toe</a>.</p>`}
      ${t.notes ? `<h3>Notities</h3><p class="prewrap">${esc(t.notes)}</p>` : ''}
    </section>
    <section class="card">
      <h2>${me ? `Jouw taken, ${esc(me.name)}` : 'Open taken'}</h2>
      ${(me ? myTasks : t.checklist.filter((x) => !x.done).slice(0, 6)).map((x) => `<label class="check"><input type="checkbox" data-check="${x.id}"> ${esc(x.title)}${x.due_date ? ` <small class="muted">vóór ${fmtDate(x.due_date)}</small>` : ''}</label>`).join('') || '<p class="muted">Niets open 🎉</p>'}
      <h3>Laatste activiteit</h3>
      <ul class="activity">${t.activity.slice(0, 8).map((a) => `<li><span>${a.who ? `<strong>${esc(a.who)}</strong>: ` : ''}${esc(a.text)}</span><time class="muted">${timeAgo(a.created_at)}</time></li>`).join('') || '<li class="muted">Nog niks gebeurd</li>'}</ul>
    </section>
  </div>`;
}
function optionMini(o) {
  return `<div class="mini"><strong>${o.url ? `<a href="${esc(o.url)}" target="_blank" rel="noopener noreferrer">${esc(o.title)} ↗</a>` : esc(o.title)}</strong>
    <div class="muted">${esc(o.location)}${o.pp ? ` · ${eur(o.pp)} p.p.` : ''} · ${o.score >= 0 ? '+' : ''}${o.score} stemmen</div></div>`;
}
function timeAgo(s) {
  const d = (Date.now() - new Date(s.replace(' ', 'T') + 'Z')) / 1000;
  if (d < 60) return 'net';
  if (d < 3600) return Math.floor(d / 60) + ' min';
  if (d < 86400) return Math.floor(d / 3600) + ' uur';
  return Math.floor(d / 86400) + ' d';
}

// --- opties
function tabOptions(t, c, me) {
  let list = c.options.filter((o) => (state.filterKind === 'alle' || o.kind === state.filterKind) && (state.showAfgevallen || o.status !== 'afgevallen'));
  const rank = { geboekt: 0, gekozen: 1, favoriet: 2, idee: 3, afgevallen: 4 };
  list.sort(state.sort === 'prijs' ? (a, b) => (a.pp || 1e9) - (b.pp || 1e9)
    : state.sort === 'status' ? (a, b) => rank[a.status] - rank[b.status] || b.score - a.score
    : (a, b) => b.score - a.score || (a.pp || 1e9) - (b.pp || 1e9));
  const hidden = c.options.filter((o) => o.status === 'afgevallen').length;
  return `
  <div class="toolbar">
    ${state.config.aiEnabled ? '<button class="btn primary" data-act="ai-import">✨ Link plakken</button><button class="btn" data-act="add-option">+ Handmatig</button>' : '<button class="btn primary" data-act="add-option">+ Optie toevoegen</button>'}
    <select id="filter-kind" aria-label="Soort"><option value="alle">Alle soorten</option>${Object.entries(KINDS).map(([k, l]) => `<option value="${k}" ${state.filterKind === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <select id="sort" aria-label="Sorteren"><option value="score" ${state.sort === 'score' ? 'selected' : ''}>Meeste stemmen</option><option value="prijs" ${state.sort === 'prijs' ? 'selected' : ''}>Goedkoopst p.p.</option><option value="status" ${state.sort === 'status' ? 'selected' : ''}>Status</option></select>
    ${hidden ? `<label class="small"><input type="checkbox" id="show-af" ${state.showAfgevallen ? 'checked' : ''}> toon afgevallen (${hidden})</label>` : ''}
  </div>
  ${list.length ? `<div class="options">${list.map((o) => optionCard(t, o, me)).join('')}</div>`
    : `<div class="card center pad"><p class="muted">Nog geen opties. Plak een link van Booking, Airbnb, een park-website of waar dan ook${state.config.aiEnabled ? ', de AI vult de rest in' : ''}.</p></div>`}`;
}
function optionCard(t, o, me) {
  const myVote = me ? o.votes.find((v) => v.participant_id === me.id)?.value || 0 : 0;
  const ups = o.votes.filter((v) => v.value > 0).map((v) => pname(t, v.participant_id));
  const downs = o.votes.filter((v) => v.value < 0).map((v) => pname(t, v.participant_id));
  const n = nights(o.check_in || t.start_date, o.check_out || t.end_date);
  return `
  <article class="card option ${o.status === 'afgevallen' ? 'dim' : ''}" id="opt-${o.id}">
    ${o.image_url ? `<img class="opt-img" src="${esc(o.image_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
    <div class="opt-top">
      <span class="kind">${KINDS[o.kind] || o.kind}</span>
      <select class="status-select ${STATUSES[o.status].cls}" data-status="${o.id}" aria-label="Status">${Object.entries(STATUSES).map(([k, s]) => `<option value="${k}" ${o.status === k ? 'selected' : ''}>${s.label}</option>`).join('')}</select>
    </div>
    <h3>${o.url ? `<a href="${esc(o.url)}" target="_blank" rel="noopener noreferrer">${esc(o.title)} <span class="ext">↗ ${esc(host(o.url))}</span></a>` : esc(o.title)}</h3>
    ${o.location ? `<p class="muted">📍 ${esc(o.location)}</p>` : ''}
    <div class="price">
      ${o.total_price ? `<strong>${eur(o.pp)}</strong> <span class="muted">p.p.</span> <span class="muted">· ${eur(o.total_price)} totaal${n && o.kind === 'accommodatie' ? ` · ${eur(o.total_price / n)}/nacht` : ''}</span>` : '<span class="muted">Prijs nog onbekend</span>'}
    </div>
    <div class="facts">
      ${o.max_persons ? `<span>👥 max ${o.max_persons}</span>` : ''}
      ${o.min_age ? `<span>🔞 ${o.min_age}+</span>` : ''}
      ${o.check_in ? `<span>📅 ${fmtDate(o.check_in)}${o.check_out ? ' – ' + fmtDate(o.check_out) : ''}</span>` : ''}
    </div>
    ${o.warnings.map((w) => `<p class="warn">⚠️ ${esc(w)}</p>`).join('')}
    ${o.notes ? `<p class="prewrap notes">${esc(o.notes)}</p>` : ''}
    ${aiBlock(o)}
    <div class="opt-bottom">
      <div class="votes">
        <button class="vote ${myVote > 0 ? 'on up' : ''}" data-vote="${o.id}" data-val="${myVote > 0 ? 0 : 1}" title="${esc(ups.join(', ') || 'Nog niemand')}" ${me ? '' : 'disabled'}>👍 ${ups.length}</button>
        <button class="vote ${myVote < 0 ? 'on down' : ''}" data-vote="${o.id}" data-val="${myVote < 0 ? 0 : -1}" title="${esc(downs.join(', ') || 'Nog niemand')}" ${me ? '' : 'disabled'}>👎 ${downs.length}</button>
        <span class="voters muted">${esc(ups.join(', '))}</span>
      </div>
      <div>
        ${state.config.aiEnabled ? `<button class="icon-btn" data-analyze="${o.id}" title="${o.ai_updated_at ? 'AI-analyse vernieuwen' : 'Laat AI deze optie analyseren'}" aria-label="AI-analyse">✨</button>` : ''}
        <button class="icon-btn" data-edit-option="${o.id}" title="Bewerken" aria-label="Bewerken">✎</button>
        <button class="icon-btn" data-del-option="${o.id}" title="Verwijderen" aria-label="Verwijderen">🗑</button>
      </div>
    </div>
  </article>`;
}

const FACT_LABELS = { unit: '🛏️ Indeling', pool: '🏊 Zwembad', beach: '🏖️ Strand', nightlife: '🍻 Uitgaan', activities: '🏄 Activiteiten', vibe: '✨ Sfeer', house_rules: '📋 Regels' };
function aiBlock(o) {
  if (!o.ai_updated_at) return '';
  const facts = Object.entries(o.ai_facts || {}).filter(([, v]) => v && !/^onbekend$/i.test(v));
  return `<div class="ai">
    ${o.ai_summary ? `<p class="ai-sum">${esc(o.ai_summary)}</p>` : ''}
    <div class="proscons">
      ${o.ai_pros.length ? `<ul class="pros">${o.ai_pros.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${o.ai_cons.length ? `<ul class="cons">${o.ai_cons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    </div>
    ${facts.length || o.ai_price_note ? `<details><summary>Details${o.ai_confidence ? ` <span class="muted">· zekerheid ${esc(o.ai_confidence)}</span>` : ''}</summary>
      <dl class="facts-list">${facts.map(([k, v]) => `<dt>${FACT_LABELS[k] || esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}
      ${o.ai_price_note ? `<dt>💶 Prijs</dt><dd>${esc(o.ai_price_note)}</dd>` : ''}</dl></details>` : ''}
  </div>`;
}

function importForm() {
  return `
  <h2>✨ Optie toevoegen met AI</h2>
  <p class="muted small">Plak een link van Booking, Airbnb, een vakantiepark of vlucht. De AI leest de pagina en vult de prijs, de max. personen, de leeftijdsregels en de sterke en zwakke punten voor jullie groep in.</p>
  <div class="form">
    <label>Link<input name="url" type="url" inputmode="url" placeholder="https://www.booking.com/hotel/…" autofocus></label>
    <label>Extra info <small>(optioneel: prijs, de tekst van de pagina; handig als een site de AI blokkeert)</small>
      <textarea name="text" rows="3" placeholder="Bijv. €1.640 voor 7 nachten, 2 slaapkamers, zwembad…"></textarea></label>
    <p class="small muted">Tip: zet je data en 5 personen al in de Booking-link, dan klopt de prijs beter.</p>
  </div>`;
}

// --- vergelijken
const CRIT_DEFAULT = [['prijs', 'Prijs p.p.'], ['ruimte', 'Ruimte & indeling'], ['sfeer', 'Sfeer & jongeren'], ['activiteiten', 'Activiteiten & zwembad'], ['uitgaan', 'Uitgaan'], ['strand', 'Strand & surf'], ['regels', 'Regels & risico']];
function tabCompare(t, c) {
  const cmp = t.ai_comparison;
  const active = c.options.filter((o) => o.status !== 'afgevallen');
  const byId = Object.fromEntries(c.options.map((o) => [o.id, o]));
  const stale = cmp && (active.some((o) => !cmp.option_ids.includes(o.id)) || active.some((o) => o.ai_updated_at && o.ai_updated_at > (t.ai_compared_at || '').replace(' ', 'T') + 'Z'));
  const dots = (n) => `<span class="dots d${n}" title="${n}/5">${'●'.repeat(n)}${'○'.repeat(5 - n)}</span>`;
  const label = (o) => `<a href="#opties" data-jump="${o.id}">${esc(o.title)}</a>`;
  const aiPart = !state.config.aiEnabled
    ? `<section class="card"><h2>AI-advies</h2><p class="muted">AI staat uit op deze server. Zet <code>ANTHROPIC_API_KEY</code> in de omgeving om opties automatisch te laten vergelijken.</p></section>`
    : `<section class="card">
      <div class="row-between"><h2>✨ AI-advies</h2>
        <button class="btn primary" data-act="compare" ${active.length < 2 ? 'disabled' : ''}>${cmp ? 'Opnieuw vergelijken' : 'Vergelijk met AI'}</button></div>
      ${active.length < 2 ? '<p class="muted">Zet minstens twee opties neer om te vergelijken.</p>' : ''}
      ${cmp ? `
        ${stale ? '<p class="warn">Er zijn opties bijgekomen of gewijzigd sinds deze vergelijking. Vergelijk opnieuw voor een actueel advies.</p>' : ''}
        <div class="verdict">${cmp.winner_option_id && byId[cmp.winner_option_id] ? `<div class="winner">🏆 ${label(byId[cmp.winner_option_id])}</div>` : ''}<p>${esc(cmp.verdict)}</p></div>
        ${cmp.best_for.length ? `<div class="chips">${cmp.best_for.filter((b) => byId[b.option_id]).map((b) => `<span class="chip"><strong>${esc(b.label)}:</strong> ${esc(byId[b.option_id].title)}</span>`).join('')}</div>` : ''}
        <div class="table-wrap"><table class="matrix">
          <thead><tr><th></th>${cmp.ranking.filter((r) => byId[r.option_id]).map((r, i) => `<th>${i === 0 ? '🥇 ' : i === 1 ? '🥈 ' : i === 2 ? '🥉 ' : ''}${label(byId[r.option_id])}</th>`).join('')}</tr></thead>
          <tbody>
            <tr class="score-row"><td>Totaal</td>${cmp.ranking.filter((r) => byId[r.option_id]).map((r) => `<td><strong>${Number(r.score).toFixed(1)}</strong>/10</td>`).join('')}</tr>
            ${(cmp.criteria || CRIT_DEFAULT).map(([k, l]) => `<tr><td>${esc(l)}</td>${cmp.ranking.filter((r) => byId[r.option_id]).map((r) => `<td>${dots(Math.max(1, Math.min(5, r.scores[k] || 1)))}</td>`).join('')}</tr>`).join('')}
            <tr><td>Waarom</td>${cmp.ranking.filter((r) => byId[r.option_id]).map((r) => `<td class="small">${esc(r.one_liner)}</td>`).join('')}</tr>
          </tbody></table></div>
        <div class="grid2 tight">
          ${cmp.watch_outs.length ? `<div><h3>Check vóór het boeken</h3><ul class="bullets">${cmp.watch_outs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
          ${cmp.questions.length ? `<div><h3>Samen beslissen</h3><ul class="bullets">${cmp.questions.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
        </div>
        <p class="muted small">Vergeleken ${timeAgo(t.ai_compared_at) === 'net' ? 'zojuist' : timeAgo(t.ai_compared_at) + ' geleden'}. AI kan zich vergissen: check prijzen en regels altijd op de site zelf.</p>` : ''}
    </section>`;
  return `
  <section class="card wishes">
    <form id="wishes-form" class="form">
      <label>Wat vinden jullie belangrijk? <small>De AI gebruikt dit bij het beoordelen en vergelijken.</small>
        <textarea name="wishes" rows="2" placeholder="Bijv. groot zwembad met andere jongeren, uitgaan op loopafstand, surfen, max €400 p.p., eigen huisje voor 5">${esc(t.wishes)}</textarea></label>
      <div><button class="btn">Wensen opslaan</button></div>
    </form>
  </section>
  ${aiPart}
  <section class="card">
    <h2>Naast elkaar</h2>
    ${active.length ? `<div class="table-wrap"><table class="matrix plain">
      <thead><tr><th></th>${active.map((o) => `<th>${label(o)}</th>`).join('')}</tr></thead>
      <tbody>
        <tr><td>Status</td>${active.map((o) => `<td><span class="badge ${STATUSES[o.status].cls}">${STATUSES[o.status].label}</span></td>`).join('')}</tr>
        <tr><td>Plaats</td>${active.map((o) => `<td>${esc(o.location) || '—'}</td>`).join('')}</tr>
        <tr><td>Prijs p.p.</td>${active.map((o) => `<td>${o.pp ? `<strong>${eur(o.pp)}</strong>` : '—'}</td>`).join('')}</tr>
        <tr><td>Max. personen</td>${active.map((o) => `<td>${o.max_persons ?? '—'}</td>`).join('')}</tr>
        <tr><td>Min. leeftijd</td>${active.map((o) => `<td>${o.min_age ?? '—'}</td>`).join('')}</tr>
        <tr><td>Stemmen</td>${active.map((o) => `<td>👍 ${o.votes.filter((v) => v.value > 0).length} · 👎 ${o.votes.filter((v) => v.value < 0).length}</td>`).join('')}</tr>
        ${Object.entries(FACT_LABELS).map(([k, l]) => active.some((o) => o.ai_facts?.[k]) ? `<tr><td>${l}</td>${active.map((o) => `<td class="small">${esc(o.ai_facts?.[k] || '—')}</td>`).join('')}</tr>` : '').join('')}
        <tr><td>Let op</td>${active.map((o) => `<td class="small">${o.warnings.map((w) => `⚠️ ${esc(w)}`).join('<br>') || '—'}</td>`).join('')}</tr>
      </tbody></table></div>` : '<p class="muted">Nog geen opties.</p>'}
  </section>`;
}

function optionForm(o = {}) {
  return `
  <h2>${o.id ? 'Optie bewerken' : 'Optie toevoegen'}</h2>
  <div class="form">
    <label>Titel<input name="title" required maxlength="200" value="${esc(o.title)}" placeholder="Bijv. Las Marismas Corralejo"></label>
    <label>Link (Booking, Airbnb, …)<input name="url" type="url" inputmode="url" value="${esc(o.url)}" placeholder="https://"></label>
    <div class="row">
      <label>Soort<select name="kind">${Object.entries(KINDS).map(([k, l]) => `<option value="${k}" ${(o.kind || 'accommodatie') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label>Plaats<input name="location" maxlength="200" value="${esc(o.location)}"></label>
    </div>
    <div class="row">
      <label>Totaalprijs hele groep (€)<input name="total_price" inputmode="decimal" value="${o.total_price || ''}"></label>
      <label>Max. personen<input name="max_persons" type="number" min="1" value="${o.max_persons ?? ''}"></label>
      <label>Min. leeftijd<input name="min_age" type="number" min="0" value="${o.min_age ?? ''}"></label>
    </div>
    <div class="row">
      <label>Van<input type="date" name="check_in" value="${esc(o.check_in)}"></label>
      <label>Tot<input type="date" name="check_out" value="${esc(o.check_out)}"></label>
      <label>Status<select name="status">${Object.entries(STATUSES).map(([k, s]) => `<option value="${k}" ${(o.status || 'idee') === k ? 'selected' : ''}>${s.label}</option>`).join('')}</select></label>
    </div>
    <label>Notities<textarea name="notes" rows="3" placeholder="Zwembad, huisregels, annuleringsvoorwaarden…">${esc(o.notes)}</textarea></label>
  </div>`;
}

// --- budget
function tabBudget(t, c) {
  const byKind = {};
  for (const o of c.committed) byKind[o.kind] = (byKind[o.kind] || 0) + o.pp;
  const rest = t.budget_pp ? t.budget_pp - c.budgetPP : null;
  return `
  <div class="grid2">
    <section class="card">
      <h2>Kosten per persoon</h2>
      <p class="muted small">Op basis van opties met status <em>Gekozen</em> of <em>Geboekt</em>, gedeeld door ${c.n} personen.</p>
      <table class="tbl">
        ${Object.entries(byKind).map(([k, v]) => `<tr><td>${KINDS[k]}</td><td class="num">${eur(v, 2)}</td></tr>`).join('') || '<tr><td class="muted" colspan="2">Nog niets gekozen</td></tr>'}
        <tr class="total"><td>Totaal p.p.</td><td class="num">${eur(c.committedPP, 2)}</td></tr>
        ${t.budget_pp && t.budget_excl_flights ? `<tr><td>Telt mee voor budget <small class="muted">(excl. vlucht)</small></td><td class="num">${eur(c.budgetPP, 2)}</td></tr>` : ''}
        ${t.budget_pp ? `<tr><td>Budget p.p.</td><td class="num">${eur(t.budget_pp, 2)}</td></tr>
        <tr class="${rest < 0 ? 'neg' : 'pos'}"><td>${rest < 0 ? 'Over budget' : 'Nog over'}</td><td class="num">${eur(Math.abs(rest), 2)}</td></tr>` : ''}
      </table>
      <h3>Wie betaalt wie terug?</h3>
      ${c.settle.length ? `<ul class="settle">${c.settle.map((s) => `<li><strong>${esc(pname(t, s.from))}</strong> → <strong>${esc(pname(t, s.to))}</strong> <span class="num">${eur(s.amount, 2)}</span></li>`).join('')}</ul>`
        : '<p class="muted">Iedereen staat quitte. 👌</p>'}
      <h3>Saldo per persoon</h3>
      <table class="tbl">${t.participants.map((p) => { const b = Math.round((c.bal[p.id] || 0) * 100) / 100; return `<tr><td>${esc(p.name)}</td><td class="num ${b < 0 ? 'neg' : b > 0 ? 'pos' : ''}">${b > 0 ? '+' : ''}${eur(b, 2)}</td></tr>`; }).join('')}</table>
    </section>
    <section class="card">
      <h2>Uitgaven <small class="muted">(${eur(c.spent, 2)} totaal)</small></h2>
      ${t.participants.length ? `<button class="btn primary" data-act="add-expense">+ Uitgave toevoegen</button>` : '<p class="muted">Voeg eerst deelnemers toe.</p>'}
      <ul class="expenses">${t.expenses.map((e) => `
        <li><div><strong>${esc(e.description)}</strong><div class="muted small">${esc(pname(t, e.paid_by))} betaalde${e.date ? ' · ' + fmtDate(e.date) : ''} · verdeeld over ${e.split_between.length === t.participants.length ? 'iedereen' : esc(e.split_between.map((id) => pname(t, id)).join(', '))}</div></div>
        <div class="num">${eur(e.amount, 2)} <button class="icon-btn" data-edit-expense="${e.id}" aria-label="Bewerken">✎</button><button class="icon-btn" data-del-expense="${e.id}" aria-label="Verwijderen">🗑</button></div></li>`).join('') || '<li class="muted">Nog geen uitgaven.</li>'}</ul>
    </section>
  </div>`;
}
function expenseForm(t, e = {}, me) {
  const split = e.split_between || t.participants.map((p) => p.id);
  const payer = e.paid_by ?? me?.id;
  return `
  <h2>${e.id ? 'Uitgave bewerken' : 'Uitgave toevoegen'}</h2>
  <div class="form">
    <label>Omschrijving<input name="description" required maxlength="200" value="${esc(e.description)}" placeholder="Aanbetaling huisje"></label>
    <div class="row">
      <label>Bedrag (€)<input name="amount" required inputmode="decimal" value="${e.amount ?? ''}"></label>
      <label>Datum<input type="date" name="date" value="${esc(e.date || new Date().toISOString().slice(0, 10))}"></label>
    </div>
    <label>Betaald door<select name="paid_by" required>${t.participants.map((p) => `<option value="${p.id}" ${p.id === payer ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
    <fieldset><legend>Verdelen over</legend>${t.participants.map((p) => `<label class="check"><input type="checkbox" name="split" value="${p.id}" ${split.includes(p.id) ? 'checked' : ''}> ${esc(p.name)}</label>`).join('')}</fieldset>
  </div>`;
}

// --- checklist
function tabChecklist(t) {
  const opts = (sel) => `<option value="">Niemand</option>${t.participants.map((p) => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}`;
  return `
  <section class="card">
    <form id="add-check" class="inline-form">
      <input name="title" required maxlength="200" placeholder="Nieuwe taak, bijv. 'Surfplanken huren'" aria-label="Nieuwe taak">
      <select name="assignee_id" aria-label="Wie">${opts(null)}</select>
      <input type="date" name="due_date" aria-label="Deadline">
      <button class="btn primary">Toevoegen</button>
    </form>
    <ul class="checklist">${t.checklist.map((x) => `
      <li class="${x.done ? 'done' : ''}">
        <label class="check grow"><input type="checkbox" data-check="${x.id}" ${x.done ? 'checked' : ''}> <span>${esc(x.title)}</span></label>
        <select data-assign="${x.id}" aria-label="Wie regelt dit">${opts(x.assignee_id)}</select>
        <input type="date" data-due="${x.id}" value="${esc(x.due_date)}" aria-label="Deadline">
        <button class="icon-btn" data-del-check="${x.id}" aria-label="Verwijderen">🗑</button>
      </li>`).join('') || '<li class="muted">Leeg.</li>'}</ul>
  </section>`;
}

// --- groep
function tabGroup(t) {
  return `
  <div class="grid2">
    <section class="card">
      <h2>Groep (${t.participants.length})</h2>
      <p class="muted small">Leeftijd is optioneel; daarmee waarschuwt de app als een verblijf een minimumleeftijd heeft.</p>
      <ul class="people">${t.participants.map((p) => `
        <li><input value="${esc(p.name)}" data-pname="${p.id}" aria-label="Naam" maxlength="60">
          <input type="number" min="0" max="120" value="${p.age ?? ''}" data-page="${p.id}" placeholder="leeftijd" aria-label="Leeftijd">
          <button class="icon-btn" data-del-person="${p.id}" aria-label="Verwijderen">🗑</button></li>`).join('')}</ul>
      <form id="add-person" class="inline-form">
        <input name="name" required maxlength="60" placeholder="Naam" aria-label="Naam">
        <input name="age" type="number" min="0" max="120" placeholder="Leeftijd" aria-label="Leeftijd">
        <button class="btn primary">Toevoegen</button>
      </form>
      <h3>Uitnodigen</h3>
      <p class="muted small">Iedereen met de link kan meekijken en meebewerken. Deel hem alleen met de groep.</p>
      <div class="copy"><input readonly value="${esc(location.origin + '/t/' + t.id)}" id="share-url" aria-label="Deellink"><button class="btn" id="share2">Kopieer</button></div>
    </section>
    <section class="card">
      <h2>Tripgegevens</h2>
      <form id="trip-form" class="form">
        <label>Naam<input name="name" required maxlength="120" value="${esc(t.name)}"></label>
        <label>Bestemming<input name="destination" maxlength="120" value="${esc(t.destination)}"></label>
        <div class="row"><label>Van<input type="date" name="start_date" value="${esc(t.start_date)}"></label><label>Tot<input type="date" name="end_date" value="${esc(t.end_date)}"></label></div>
        <label>Budget p.p. (€)<input name="budget_pp" inputmode="decimal" value="${t.budget_pp || ''}"></label>
        <label class="check"><input type="checkbox" name="budget_excl_flights" value="1" ${t.budget_excl_flights ? 'checked' : ''}> Budget is zonder vluchten</label>
        <label>Notities<textarea name="notes" rows="4" placeholder="Wensen, afspraken, vertrekluchthaven…">${esc(t.notes)}</textarea></label>
        <button class="btn primary">Opslaan</button>
      </form>
      <details class="danger"><summary>Trip verwijderen</summary>
        <p class="small">Dit verwijdert alles voor de hele groep. Typ de naam van de trip om te bevestigen.</p>
        <div class="inline-form"><input id="confirm-del" placeholder="${esc(t.name)}"><button class="btn danger-btn" id="del-trip">Verwijderen</button></div>
      </details>
    </section>
  </div>`;
}

// ---------- modal ----------
function openModal(html, onSubmit, opts = {}) {
  const dlg = $('#modal'), form = $('#modal-form');
  form.innerHTML = html + `<div class="modal-actions"><button value="cancel" formnovalidate class="btn">Annuleren</button><button value="ok" class="btn primary">${opts.okText || 'Opslaan'}</button></div>`;
  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') { if (form.dataset.busy) e.preventDefault(); return; }
    e.preventDefault();
    if (form.dataset.busy) return;
    form.dataset.busy = '1';
    const btn = form.querySelector('button[value=ok]'); const label = btn.textContent;
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> ' + (opts.busyText || 'Bezig…');
    try { await onSubmit(form); dlg.close(); } catch { /* toast al getoond */ }
    finally { delete form.dataset.busy; btn.disabled = false; btn.textContent = label; }
  };
  dlg.oncancel = (e) => { if (form.dataset.busy) e.preventDefault(); };
  dlg.showModal();
  form.querySelector('input,select,textarea')?.focus();
}

// ---------- events ----------
function bindTrip() {
  const t = state.trip;
  const meId = store.me(t.id);
  const on = (sel, ev, fn) => app.querySelectorAll(sel).forEach((el) => el.addEventListener(ev, (e) => fn(el, e)));

  on('[data-tab]', 'click', (el, e) => { e.preventDefault(); state.tab = el.dataset.tab; history.replaceState({}, '', '#' + state.tab); render(); window.scrollTo(0, 0); });
  const share = async () => {
    const url = location.origin + '/t/' + t.id;
    if (navigator.share && matchMedia('(pointer:coarse)').matches) { try { await navigator.share({ title: t.name, url }); return; } catch { /* annuleren */ } }
    try { await navigator.clipboard.writeText(url); toast('Link gekopieerd 📋'); } catch { prompt('Kopieer deze link', url); }
  };
  $('#share')?.addEventListener('click', share);
  $('#share2')?.addEventListener('click', share);

  // opties
  on('[data-act="ai-import"]', 'click', () => openModal(importForm(), (f) => {
    const d = Object.fromEntries(new FormData(f));
    return mutate('POST', '/options/import', { ...d, created_by: meId }).then(() => toast('Optie toegevoegd en geanalyseerd ✨'));
  }, { okText: '✨ Lees uit', busyText: 'AI leest de pagina… (±30-60 sec)' }));
  on('[data-analyze]', 'click', async (el) => {
    el.disabled = true; el.innerHTML = '<span class="spinner"></span>'; toast('AI analyseert deze optie… (±30-60 sec)');
    try { await mutate('POST', `/options/${el.dataset.analyze}/analyze`, {}); toast('Analyse bijgewerkt ✨'); } catch { el.disabled = false; el.textContent = '✨'; }
  });
  on('[data-act="compare"]', 'click', async (el) => {
    el.disabled = true; el.innerHTML = '<span class="spinner"></span> AI vergelijkt… (±1 min)';
    try { await mutate('POST', '/compare', {}); toast('Vergelijking klaar 🏆'); } catch { el.disabled = false; el.textContent = 'Vergelijk met AI'; }
  });
  on('#wishes-form', 'submit', (el, e) => { e.preventDefault(); mutate('PATCH', '', { wishes: el.wishes.value }).then(() => toast('Wensen opgeslagen')); });
  on('[data-jump]', 'click', (el, e) => { e.preventDefault(); state.tab = 'opties'; history.replaceState({}, '', '#opties'); render(); document.getElementById('opt-' + el.dataset.jump)?.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
  on('[data-act="add-option"]', 'click', () => openModal(optionForm(), (f) => mutate('POST', '/options', { ...Object.fromEntries(new FormData(f)), created_by: meId }).then(() => toast('Optie toegevoegd'))));
  on('[data-edit-option]', 'click', (el) => { const o = t.options.find((x) => x.id === +el.dataset.editOption); openModal(optionForm(o), (f) => mutate('PATCH', '/options/' + o.id, Object.fromEntries(new FormData(f)))); });
  on('[data-del-option]', 'click', (el) => { const o = t.options.find((x) => x.id === +el.dataset.delOption); if (confirm(`"${o.title}" verwijderen?`)) mutate('DELETE', '/options/' + o.id); });
  on('[data-status]', 'change', (el) => mutate('PATCH', '/options/' + el.dataset.status, { status: el.value }));
  on('[data-vote]', 'click', (el) => mutate('PUT', `/options/${el.dataset.vote}/vote`, { participant_id: meId, value: +el.dataset.val }));
  on('#filter-kind', 'change', (el) => { state.filterKind = el.value; render(); });
  on('#sort', 'change', (el) => { state.sort = el.value; render(); });
  on('#show-af', 'change', (el) => { state.showAfgevallen = el.checked; render(); });

  // uitgaven
  const expPayload = (f) => { const d = new FormData(f); return { description: d.get('description'), amount: d.get('amount'), date: d.get('date'), paid_by: +d.get('paid_by'), split_between: d.getAll('split').map(Number) }; };
  const me = t.participants.find((p) => p.id === meId);
  on('[data-act="add-expense"]', 'click', () => openModal(expenseForm(t, {}, me), (f) => mutate('POST', '/expenses', expPayload(f))));
  on('[data-edit-expense]', 'click', (el) => { const e = t.expenses.find((x) => x.id === +el.dataset.editExpense); openModal(expenseForm(t, e, me), (f) => mutate('PATCH', '/expenses/' + e.id, expPayload(f))); });
  on('[data-del-expense]', 'click', (el) => { if (confirm('Uitgave verwijderen?')) mutate('DELETE', '/expenses/' + el.dataset.delExpense); });

  // checklist
  on('[data-check]', 'change', (el) => mutate('PATCH', '/checklist/' + el.dataset.check, { done: el.checked }));
  on('[data-assign]', 'change', (el) => mutate('PATCH', '/checklist/' + el.dataset.assign, { assignee_id: el.value || null }));
  on('[data-due]', 'change', (el) => mutate('PATCH', '/checklist/' + el.dataset.due, { due_date: el.value }));
  on('[data-del-check]', 'click', (el) => mutate('DELETE', '/checklist/' + el.dataset.delCheck));
  on('#add-check', 'submit', (el, e) => { e.preventDefault(); const d = Object.fromEntries(new FormData(el)); mutate('POST', '/checklist', { ...d, assignee_id: d.assignee_id || null }); });

  // groep
  on('#add-person', 'submit', (el, e) => { e.preventDefault(); mutate('POST', '/participants', Object.fromEntries(new FormData(el))); });
  on('[data-pname]', 'change', (el) => mutate('PATCH', '/participants/' + el.dataset.pname, { name: el.value }));
  on('[data-page]', 'change', (el) => mutate('PATCH', '/participants/' + el.dataset.page, { age: el.value }));
  on('[data-del-person]', 'click', (el) => { const p = t.participants.find((x) => x.id === +el.dataset.delPerson); if (confirm(`${p.name} uit de groep halen? Stemmen en verdelingen van ${p.name} vervallen.`)) mutate('DELETE', '/participants/' + p.id); });
  on('#trip-form', 'submit', (el, e) => { e.preventDefault(); mutate('PATCH', '', { ...Object.fromEntries(new FormData(el)), budget_excl_flights: el.budget_excl_flights.checked }).then(() => toast('Opgeslagen')); });
  on('#del-trip', 'click', async () => {
    try { await mutate('DELETE', '', { confirm_name: $('#confirm-del').value }); store.removeRecent(t.id); go('/'); toast('Trip verwijderd'); } catch { /* toast */ }
  });
}

route();
