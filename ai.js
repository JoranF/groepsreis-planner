'use strict';
// AI-functies: link uitlezen en opties vergelijken met Claude.
const Anthropic = require('@anthropic-ai/sdk');

const MODEL = process.env.AI_MODEL || 'claude-opus-5-5';
let client = null;
function getClient() {
  if (!client) client = new Anthropic.Anthropic(); // leest ANTHROPIC_API_KEY
  return client;
}
function setClient(c) { client = c; } // voor tests
const enabled = () => Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || client);

class AiError extends Error {}

const nullable = (type, extra = {}) => ({ anyOf: [{ type, ...extra }, { type: 'null' }] });
const obj = (properties) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const strList = { type: 'array', items: { type: 'string' } };

const OPTION_SCHEMA = obj({
  title: { type: 'string', description: 'Naam van de accommodatie/optie' },
  kind: { type: 'string', enum: ['accommodatie', 'vlucht', 'auto', 'activiteit', 'overig'] },
  location: { type: 'string', description: 'Plaats, regio en land' },
  total_price: nullable('number', { description: 'Totaalprijs in euro voor de hele groep en de hele periode, alleen als die echt bekend is' }),
  price_note: { type: 'string', description: 'Hoe de prijs is bepaald of waarom hij onbekend is' },
  max_persons: nullable('integer', { description: 'Maximale bezetting per unit' }),
  min_age: nullable('integer', { description: 'Minimumleeftijd van de hoofdboeker/groepsregels, als genoemd' }),
  image_url: nullable('string', { description: 'Directe URL van een hoofdfoto (og:image), als gevonden' }),
  summary: { type: 'string', description: 'Twee zinnen: wat is het en voor wie past het' },
  pros: { ...strList, description: '3-5 sterke punten voor DEZE groep' },
  cons: { ...strList, description: '2-4 zwakke punten of risico’s voor deze groep' },
  facts: obj({
    unit: { type: 'string', description: 'Indeling: slaapkamers, bedden, eigen keuken' },
    pool: { type: 'string', description: 'Zwembad(en), gedeeld of privé, of "onbekend"' },
    beach: { type: 'string', description: 'Afstand tot strand' },
    nightlife: { type: 'string', description: 'Uitgaan/bars in de buurt en afstand' },
    activities: { type: 'string', description: 'Sport, surf, activiteiten op of rond het park' },
    vibe: { type: 'string', description: 'Sfeer en publiek (families, jongeren, rustig, feest)' },
    house_rules: { type: 'string', description: 'Relevante huisregels: groepen, leeftijd, borg, feesten' },
  }),
  confidence: { type: 'string', enum: ['hoog', 'middel', 'laag'], description: 'Hoe zeker je bent over de gegevens' },
});

const CRITERIA = [
  ['prijs', 'Prijs p.p.'], ['ruimte', 'Ruimte & indeling'], ['sfeer', 'Sfeer & jongeren'],
  ['activiteiten', 'Activiteiten & zwembad'], ['uitgaan', 'Uitgaan'], ['strand', 'Strand & surf'], ['regels', 'Regels & risico'],
];
const COMPARE_SCHEMA = obj({
  verdict: { type: 'string', description: 'Advies in 2-4 zinnen: welke optie en waarom' },
  winner_option_id: nullable('integer'),
  ranking: {
    type: 'array',
    items: obj({
      option_id: { type: 'integer' },
      score: { type: 'number', description: 'Totaalscore 0-10 voor deze groep' },
      one_liner: { type: 'string', description: 'Eén zin waarom deze plek' },
      scores: obj(Object.fromEntries(CRITERIA.map(([k]) => [k, { type: 'integer', description: '1 (slecht) t/m 5 (top)' }]))),
    }),
  },
  best_for: { type: 'array', items: obj({ label: { type: 'string' }, option_id: { type: 'integer' } }), description: 'Bijv. "Goedkoopst", "Beste feest", "Meeste ruimte"' },
  watch_outs: { ...strList, description: 'Concrete dingen om te checken vóór het boeken' },
  questions: { ...strList, description: 'Vragen die de groep onderling moet beslissen' },
});

function tripContext(trip) {
  const ages = trip.participants.map((p) => p.age).filter((a) => a != null);
  return [
    `Groep: ${trip.participants.length} personen${ages.length ? ` (leeftijden ${ages.join(', ')})` : ''}.`,
    trip.destination && `Bestemming(en): ${trip.destination}.`,
    trip.start_date && `Periode: ${trip.start_date} t/m ${trip.end_date || '?'}.`,
    trip.budget_pp ? `Budget: €${trip.budget_pp} p.p.${trip.budget_excl_flights ? ' exclusief vluchten' : ''}.` : '',
    trip.wishes && `Wensen van de groep: ${trip.wishes}`,
  ].filter(Boolean).join('\n');
}

async function run({ system, content, schema, tools, effort = 'medium', maxTokens = 16000 }) {
  const c = getClient();
  const messages = [{ role: 'user', content }];
  const params = {
    model: MODEL,
    max_tokens: maxTokens,
    system,
    output_config: { effort, format: { type: 'json_schema', schema } },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    messages,
    ...(tools ? { tools } : {}),
  };
  let res;
  try {
    res = await c.beta.messages.create(params);
    for (let i = 0; i < 5 && res.stop_reason === 'pause_turn'; i++) {
      messages.push({ role: 'assistant', content: res.content });
      const container = res.container?.id;
      res = await c.beta.messages.create({ ...params, messages, ...(container ? { container } : {}) });
    }
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new AiError('AI-sleutel ongeldig (ANTHROPIC_API_KEY)');
    if (e instanceof Anthropic.RateLimitError) throw new AiError('AI is even te druk, probeer het zo opnieuw');
    if (e instanceof Anthropic.APIError) throw new AiError(`AI-fout (${e.status ?? 'verbinding'})`);
    throw e;
  }
  if (res.stop_reason === 'refusal') throw new AiError('AI weigerde dit verzoek');
  if (res.stop_reason === 'max_tokens') throw new AiError('AI-antwoord was te lang, probeer opnieuw');
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try { return JSON.parse(text); } catch { throw new AiError('AI gaf geen bruikbaar antwoord, probeer opnieuw'); }
}

const EXTRACT_SYSTEM = `Je helpt een vriendengroep een vakantie kiezen. Je krijgt een link (Booking, Airbnb, een park-website, vluchtsite enz.) en soms extra tekst die iemand heeft geplakt.
Gebruik web_fetch om de pagina te openen. Lukt dat niet of staat er weinig op, zoek dan met web_search naar dezelfde accommodatie (officiële site, reviews).
Vul de velden zo feitelijk mogelijk in, in het Nederlands. Verzin geen prijzen: zet total_price alleen als je een duidelijke totaalprijs voor deze groep en periode ziet of uit een prijs per nacht × nachten kunt berekenen; leg dat uit in price_note.
Beoordeel sterke en zwakke punten vanuit DEZE groep en hun wensen. Let extra op leeftijdsgrenzen en regels voor jongerengroepen, maximale bezetting per unit, en afstand tot strand en uitgaan.`;

async function extractOption(trip, url, pastedText) {
  const content = [
    tripContext(trip),
    url ? `Link: ${url}` : '',
    pastedText ? `Geplakte info van de gebruiker:\n${pastedText.slice(0, 8000)}` : '',
    'Lees deze optie uit en geef het resultaat als JSON volgens het schema.',
  ].filter(Boolean).join('\n\n');
  return run({
    system: EXTRACT_SYSTEM,
    content,
    schema: OPTION_SCHEMA,
    tools: url ? [
      { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 3 },
      { type: 'web_search_20260318', name: 'web_search', max_uses: 3 },
    ] : undefined,
  });
}

const COMPARE_SYSTEM = `Je bent een eerlijke reisadviseur voor een vriendengroep. Vergelijk de opties op dezelfde criteria en geef een duidelijk advies in het Nederlands.
Criteria (score 1-5): ${CRITERIA.map(([k, l]) => `${k} = ${l}`).join('; ')}. Bij "regels" betekent 5 = geen problemen, 1 = groep valt waarschijnlijk af (leeftijd, bezetting).
Weeg de wensen van de groep en het budget zwaar mee. Een optie die de groep niet kan boeken (te klein, leeftijdsgrens) hoort onderaan. Gebruik alleen de option_id's die je krijgt; rangschik alle opties.
Als informatie ontbreekt, zeg dat in watch_outs in plaats van te gokken.`;

async function compareOptions(trip, options) {
  const n = trip.participants.length || 1;
  const list = options.map((o) => ({
    option_id: o.id, titel: o.title, soort: o.kind, plaats: o.location, link: o.url || null, status: o.status,
    totaalprijs: o.total_price || null, prijs_pp: o.total_price ? Math.round(o.total_price / n) : null,
    max_personen: o.max_persons, min_leeftijd: o.min_age, notities: o.notes || null,
    samenvatting: o.ai_summary || null, plus: safeJson(o.ai_pros), min: safeJson(o.ai_cons), feiten: safeJson(o.ai_facts),
    stemmen: { voor: o.up, tegen: o.down },
  }));
  return run({
    system: COMPARE_SYSTEM,
    content: `${tripContext(trip)}\n\nOpties:\n${JSON.stringify(list, null, 1)}`,
    schema: COMPARE_SCHEMA,
    effort: 'high',
  });
}
function safeJson(s) { try { return s ? JSON.parse(s) : null; } catch { return null; } }

// Alleen voor tests/demo: AI_MOCK=1 geeft vaste antwoorden zonder API-aanroep.
if (process.env.AI_MOCK === '1') {
  setClient({ beta: { messages: { create: async (params) => {
    const isCompare = Boolean(params.output_config.format.schema.properties.ranking);
    let out;
    if (isCompare) {
      const ids = [...params.messages[0].content.matchAll(/"option_id": (\d+)/g)].map((m) => Number(m[1]));
      out = { verdict: 'Mock: de eerste optie wint op sfeer en prijs.', winner_option_id: ids[0],
        ranking: ids.map((id, i) => ({ option_id: id, score: 8.5 - i * 1.3, one_liner: `Mock-uitleg voor optie ${id}.`,
          scores: { prijs: 5 - (i % 3), ruimte: 4, sfeer: 5 - i % 4, activiteiten: 4, uitgaan: 3 + (i % 2), strand: 3, regels: i === ids.length - 1 ? 1 : 5 } })),
        best_for: [{ label: 'Goedkoopst', option_id: ids[0] }, { label: 'Beste feest', option_id: ids[1] }],
        watch_outs: ['Check of groepen onder 25 welkom zijn.'], questions: ['Huisje met z’n vijven of twee appartementen?'] };
    } else {
      out = { title: 'Mock Resort', kind: 'accommodatie', location: 'Albufeira, Portugal', total_price: 1640, price_note: 'Mock: 7 nachten × €234',
        max_persons: 6, min_age: 18, image_url: null, summary: 'Mock-samenvatting.', pros: ['Groot zwembad', 'Veel jongeren'], cons: ['Strand 1,5 km'],
        facts: { unit: '3 slaapkamers', pool: 'Gedeeld', beach: '1,5 km', nightlife: 'Strip op 10 min', activities: 'Tennis', vibe: 'Gemengd', house_rules: 'Borg €200' }, confidence: 'middel' };
    }
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(out) }] };
  } } } });
}

module.exports = { enabled, extractOption, compareOptions, setClient, AiError, CRITERIA, MODEL };
