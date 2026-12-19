// Ablauftest für worker/gcal.js mit nachgebautem Google, Firestore und KV
import { handleGcal, scheduledGcal, icsToGoogle, parseBatch, buildBatch, googleEventId, verifyState, signState } from './gcal.js';
import worker from './worker.js';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FEHLER:', m); } };

// ── KV ──
const kv = new Map();
const KV = {
  get: async k => kv.has(k) ? kv.get(k) : null,
  put: async (k, v) => { kv.set(k, v); },
  delete: async k => { kv.delete(k); },
  list: async ({ prefix }) => ({ keys: [...kv.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }),
};
const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
const env = { RATE_LIMIT: KV, GCAL_KEY: key, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret' };

// ── Firestore-Abo ──
const FEED = 'A'.repeat(40);
const FEED2 = 'B'.repeat(40);
const feeds = {};
function ics(events, name = 'Familie') {
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', `X-WR-CALNAME:${name}`];
  for (const e of events) {
    L.push('BEGIN:VEVENT', `UID:${e.uid}@kalenderkaiser.pages.dev`, 'DTSTAMP:20261219T100000Z', `SUMMARY:${e.title}`);
    if (e.allDay) L.push(`DTSTART;VALUE=DATE:${e.start}`, `DTEND;VALUE=DATE:${e.end}`);
    else L.push(`DTSTART:${e.start}`, `DTEND:${e.end}`);
    if (e.note) L.push(`DESCRIPTION:${e.note}`);
    if (e.rrule) L.push(`RRULE:${e.rrule}`);
    L.push('END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return L.join('\r\n');
}
function setFeed(tok, events) { const s = ics(events); feeds[tok] = { ics: s, hash: 'h' + s.length + ':' + events.map(e => e.title).join() }; }

// ── Google ──
const g = { cals: {}, revoked: [], tokenCalls: 0, batchCalls: 0, calls: 0, nextCal: 1, failInsert: false, refreshInvalid: false, grantedScope: null };
function gEvents(cal) { return g.cals[cal] ||= new Map(); }
async function fakeFetch(url, init = {}) {
  g.calls++;
  const u = new URL(url);
  const method = init.method || 'GET';
  if (u.host === 'firestore.googleapis.com') {
    const tok = u.pathname.split('/').pop();
    const f = feeds[tok];
    if (!f) return new Response('{}', { status: 404 });
    return Response.json({ fields: { ics: { stringValue: f.ics }, hash: { stringValue: f.hash } } });
  }
  if (u.host === 'oauth2.googleapis.com' && u.pathname === '/token') {
    g.tokenCalls++;
    const p = new URLSearchParams(init.body);
    if (p.get('client_secret') !== 'csecret') return Response.json({ error: 'invalid_client' }, { status: 401 });
    if (p.get('grant_type') === 'authorization_code') {
      const payload = Buffer.from(JSON.stringify({ email: p.get('code') === 'code2' ? 'b@example.org' : 'a@example.org', email_verified: true })).toString('base64url');
      return Response.json({ access_token: 'AT', refresh_token: 'RT-' + p.get('code'), scope: g.grantedScope ?? `openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/calendar.app.created`, id_token: `x.${payload}.y` });
    }
    if (g.refreshInvalid) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    return Response.json({ access_token: 'AT' });
  }
  if (u.host === 'oauth2.googleapis.com' && u.pathname === '/revoke') { g.revoked.push(u.searchParams.get('token')); return new Response('', { status: 200 }); }
  if (u.host === 'www.googleapis.com' && u.pathname === '/calendar/v3/calendars' && method === 'POST') {
    const id = `cal${g.nextCal++}@group.calendar.google.com`; gEvents(id);
    return Response.json({ id, summary: JSON.parse(init.body).summary });
  }
  let m = /^\/calendar\/v3\/calendars\/([^/]+)$/.exec(u.pathname);
  if (m && u.host === 'www.googleapis.com') {
    const cal = decodeURIComponent(m[1]);
    if (!g.cals[cal]) return new Response('', { status: 404 });
    if (method === 'DELETE') { delete g.cals[cal]; return new Response(null, { status: 204 }); }
    return Response.json({ id: cal });
  }
  m = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(u.pathname);
  if (m && method === 'GET') {
    const cal = decodeURIComponent(m[1]);
    if (!g.cals[cal]) return new Response('', { status: 404 });
    return Response.json({ items: [...g.cals[cal].values()].map(e => ({ id: e.id, status: e.status, extendedProperties: e.extendedProperties })) });
  }
  if (u.href === 'https://www.googleapis.com/batch/calendar/v3') {
    g.batchCalls++;
    ok(init.headers.Authorization === 'Bearer AT', 'Batch ohne Token');
    const b = /boundary=(\S+)/.exec(init.headers['Content-Type'])[1];
    const parts = init.body.split('--' + b).filter(p => p.includes('HTTP/1.1'));
    let out = '';
    parts.forEach((p, k) => {
      const [, meth, path] = /\r\n\r\n(\w+) (\S+) HTTP\/1\.1/.exec(p);
      const jm = /\r\n\r\n(\{.*\})\r\n$/s.exec(p);
      const body = jm ? JSON.parse(jm[1]) : null;
      const pm = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(path);
      const cal = decodeURIComponent(pm[1]), id = pm[2];
      const evs = gEvents(cal);
      let st = 200;
      if (meth === 'POST') {
        if (g.failInsert) st = 500;
        else if (evs.has(body.id)) st = 409; else evs.set(body.id, body);
      } else if (meth === 'PUT') { evs.set(id, { ...body, id }); }
      else if (meth === 'DELETE') { if (evs.has(id) && evs.get(id).status !== 'cancelled') { evs.get(id).status = 'cancelled'; st = 204; } else st = 410; }
      out += `--resp\r\nContent-Type: application/http\r\nContent-ID: <response-op${k}>\r\n\r\nHTTP/1.1 ${st} X\r\nContent-Type: application/json\r\n\r\n{}\r\n`;
    });
    out += '--resp--';
    return new Response(out, { headers: { 'Content-Type': 'multipart/mixed; boundary=resp' } });
  }
  throw new Error('Unerwarteter Aufruf ' + method + ' ' + url);
}

const ORIGIN = 'https://kalenderkaiser.pages.dev';
const isAllowedOrigin = o => /^https:\/\/([a-z0-9-]+\.)?kalenderkaiser\.pages\.dev$/.test(o);
const json = (b, init = {}, o = '') => new Response(JSON.stringify(b), { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers || {}) } });
const call = (path, opts = {}) => {
  const req = new Request('https://kalender-api.thunkdarts.workers.dev' + path, { method: opts.method || 'GET', headers: { Origin: opts.origin ?? ORIGIN, 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined, redirect: 'manual' });
  return handleGcal(req, env, null, { origin: opts.origin ?? ORIGIN, isAllowedOrigin, json, fetchFn: fakeFetch });
};
async function connect(code, feed = FEED) {
  const r = await call(`/gcal/start?feed=${feed}&return=${encodeURIComponent(ORIGIN)}`);
  ok(r.status === 302, 'start leitet um');
  const loc = new URL(r.headers.get('Location'));
  ok(loc.host === 'accounts.google.com', 'zu Google');
  ok(loc.searchParams.get('access_type') === 'offline' && loc.searchParams.get('prompt') === 'consent', 'offline + consent');
  ok(loc.searchParams.get('scope').includes('calendar.app.created'), 'Scope');
  ok(loc.searchParams.get('redirect_uri') === 'https://kalender-api.thunkdarts.workers.dev/gcal/callback', 'redirect_uri');
  const cb = await call(`/gcal/callback?code=${code}&state=${encodeURIComponent(loc.searchParams.get('state'))}`);
  return cb;
}
const today = new Date();
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const inDays = n => new Date(today.getTime() + n * 86400000);

// ── 1. Reine Funktionen ──
{
  const id = googleEventId('abc@kalenderkaiser.pages.dev');
  ok(/^[a-v0-9]{5,1024}$/.test(id), 'Termin-ID base32hex: ' + id);
  ok(id === googleEventId('abc@kalenderkaiser.pages.dev') && id !== googleEventId('abd@kalenderkaiser.pages.dev'), 'ID stabil und eindeutig');
  const s = ics([
    { uid: 'e1', title: 'Zahnarzt\\, Dr. Müller', start: ymd(inDays(3)) + 'T143000', end: ymd(inDays(3)) + 'T153000', note: 'Zeile 1\\nZeile 2' },
    { uid: 'e2', title: 'Urlaub', allDay: true, start: ymd(inDays(10)), end: ymd(inDays(14)) },
    { uid: 'e3', title: 'Alt', start: ymd(inDays(-400)) + 'T100000', end: ymd(inDays(-400)) + 'T110000' },
    { uid: 'e4', title: 'Geburtstag', allDay: true, start: ymd(inDays(-400)), end: ymd(inDays(-399)), rrule: 'FREQ=YEARLY' },
    { uid: 'e5', title: 'Kaputt', start: ymd(inDays(1)) + 'T100000', end: ymd(inDays(1)) + 'T090000' },
  ]);
  const { name, events } = icsToGoogle(s);
  ok(name === 'Familie', 'Kalendername');
  ok(events.size === 4, 'alte Einzeltermine fallen weg, Serien bleiben: ' + events.size);
  const e1 = events.get(googleEventId('e1@kalenderkaiser.pages.dev'));
  ok(e1.summary === 'Zahnarzt, Dr. Müller', 'Escaping SUMMARY: ' + e1.summary);
  ok(e1.description === 'Zeile 1\nZeile 2', 'Zeilenumbruch DESCRIPTION');
  ok(e1.start.timeZone === 'Europe/Berlin' && /T14:30:00$/.test(e1.start.dateTime), 'Ortszeit Berlin');
  const e4 = events.get(googleEventId('e4@kalenderkaiser.pages.dev'));
  ok(e4.recurrence[0] === 'RRULE:FREQ=YEARLY' && e4.start.date, 'Serie ganztägig');
  const e5 = events.get(googleEventId('e5@kalenderkaiser.pages.dev'));
  ok(e5.end.dateTime === e5.start.dateTime, 'Ende vor Beginn korrigiert');
  const e2 = events.get(googleEventId('e2@kalenderkaiser.pages.dev'));
  ok(e2.end.date > e2.start.date, 'ganztägig Ende exklusiv');
  // gefaltete Zeile
  const folded = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:f1\r\nSUMMARY:Sehr langer Ti\r\n tel\r\nDTSTART;VALUE=DATE:' + ymd(inDays(2)) + '\r\nEND:VEVENT\r\nEND:VCALENDAR';
  ok([...icsToGoogle(folded).events.values()][0].summary === 'Sehr langer Titel', 'Entfalten');
  const b = buildBatch([{ method: 'DELETE', path: '/calendars/x/events/y' }], 'BB');
  ok(b.includes('DELETE /calendar/v3/calendars/x/events/y HTTP/1.1') && b.endsWith('--BB--\r\n'), 'Batch bauen');
  ok(parseBatch('--z\r\nContent-ID: <response-op1>\r\n\r\nHTTP/1.1 404 Not Found\r\n--z\r\nContent-ID: <response-op0>\r\n\r\nHTTP/1.1 200 OK\r\n--z--', 'multipart/mixed; boundary=z', 2).join() === '200,404', 'Batch lesen');
  const st = await signState(env, { f: FEED, r: ORIGIN, t: Date.now() });
  ok(await verifyState(env, st), 'State gültig');
  ok(!(await verifyState(env, st.slice(0, -2) + 'xx')), 'State manipuliert abgelehnt');
  ok(!(await verifyState(env, st, Date.now() + 16 * 60000)), 'State abgelaufen');
}

// ── 2. Verbinden + erster Abgleich ──
setFeed(FEED, [
  { uid: 'a', title: 'Training', start: ymd(inDays(1)) + 'T180000', end: ymd(inDays(1)) + 'T193000', rrule: 'FREQ=WEEKLY' },
  { uid: 'b', title: 'Elternabend', start: ymd(inDays(5)) + 'T190000', end: ymd(inDays(5)) + 'T210000' },
]);
{
  const cb = await connect('code1');
  ok(cb.status === 302 && cb.headers.get('Location') === ORIGIN + '/?gcal=ok', 'Rückkehr ok: ' + cb.headers.get('Location'));
  const idx = JSON.parse(kv.get('gcalidx:' + FEED));
  ok(idx.length === 1, 'eine Verbindung');
  const rec = JSON.parse(kv.get(`gcal:${FEED}:${idx[0]}`));
  ok(!JSON.stringify(rec).includes('RT-code1'), 'Refresh-Token verschlüsselt');
  ok(rec.email === 'a@example.org' && rec.cal === 'cal1@group.calendar.google.com', 'Datensatz');
  ok(g.cals[rec.cal].size === 2, 'zwei Termine in Google: ' + g.cals[rec.cal]?.size);
  ok(rec.h === feeds[FEED].hash && rec.err === null, 'Hash gespeichert');
}
// ── 3. Status ──
{
  const r = await call(`/gcal/status?feed=${FEED}`);
  const j = await r.json();
  ok(j.links.length === 1 && j.links[0].email === 'a@example.org' && j.links[0].cnt === 2, 'Status');
  const r2 = await call(`/gcal/status?feed=${FEED}`, { origin: 'https://evil.example' });
  ok(r2.status === 403, 'fremde Herkunft abgelehnt');
}
// ── 4. unverändert → kein Google-Aufruf ──
{
  const before = g.tokenCalls;
  const j = await (await call('/gcal/sync', { method: 'POST', body: { feed: FEED } })).json();
  ok(j.results[0].status === 'unchanged' && g.tokenCalls === before, 'unverändert spart Aufrufe');
}
// ── 5. Ändern, hinzufügen, löschen ──
setFeed(FEED, [
  { uid: 'a', title: 'Training (Halle 2)', start: ymd(inDays(1)) + 'T180000', end: ymd(inDays(1)) + 'T193000', rrule: 'FREQ=WEEKLY' },
  { uid: 'c', title: 'Oma Geburtstag', allDay: true, start: ymd(inDays(7)), end: ymd(inDays(8)) },
]);
{
  const j = await (await call('/gcal/sync', { method: 'POST', body: { feed: FEED } })).json();
  ok(j.results[0].status === 'ok' && j.results[0].changed === 3, 'Änderung übertragen: ' + JSON.stringify(j));
  const evs = g.cals['cal1@group.calendar.google.com'];
  ok(evs.get(googleEventId('a@kalenderkaiser.pages.dev')).summary === 'Training (Halle 2)', 'Titel geändert');
  ok(evs.get(googleEventId('b@kalenderkaiser.pages.dev')).status === 'cancelled', 'gelöscht');
  ok(evs.get(googleEventId('c@kalenderkaiser.pages.dev')).start.date, 'neu ganztägig');
}
// ── 6. gelöschter Termin kommt zurück (Rückgängig) → PUT statt 409 ──
setFeed(FEED, [
  { uid: 'a', title: 'Training (Halle 2)', start: ymd(inDays(1)) + 'T180000', end: ymd(inDays(1)) + 'T193000', rrule: 'FREQ=WEEKLY' },
  { uid: 'b', title: 'Elternabend', start: ymd(inDays(5)) + 'T190000', end: ymd(inDays(5)) + 'T210000' },
  { uid: 'c', title: 'Oma Geburtstag', allDay: true, start: ymd(inDays(7)), end: ymd(inDays(8)) },
]);
{
  const j = await (await call('/gcal/sync', { method: 'POST', body: { feed: FEED } })).json();
  ok(j.results[0].status === 'ok' && j.results[0].failed === 0, 'wiederhergestellt: ' + JSON.stringify(j));
  ok(g.cals['cal1@group.calendar.google.com'].get(googleEventId('b@kalenderkaiser.pages.dev')).status === 'confirmed', 'wieder aktiv');
}
// ── 7. Fehler beim Einfügen → kein Hash, nächster Lauf wiederholt ──
setFeed(FEED, [...[1, 2, 3].map(i => ({ uid: 'n' + i, title: 'Neu ' + i, start: ymd(inDays(i)) + 'T080000', end: ymd(inDays(i)) + 'T090000' }))]);
{
  g.failInsert = true;
  const j = await (await call('/gcal/sync', { method: 'POST', body: { feed: FEED } })).json();
  ok(j.results[0].status === 'partial', 'Teilfehler gemeldet');
  g.failInsert = false;
  await scheduledGcal(env, fakeFetch);
  const evs = g.cals['cal1@group.calendar.google.com'];
  ok(evs.get(googleEventId('n2@kalenderkaiser.pages.dev'))?.summary === 'Neu 2', 'Cron holt nach');
  const rec = JSON.parse(kv.get(`gcal:${FEED}:${JSON.parse(kv.get('gcalidx:' + FEED))[0]}`));
  ok(rec.err === null && rec.h === feeds[FEED].hash, 'danach sauber');
}
// ── 8. viele Termine: Batches, unter 50 Unteranfragen ──
setFeed(FEED, Array.from({ length: 700 }, (_, i) => ({ uid: 'm' + i, title: 'Termin ' + i, start: ymd(inDays(i % 60)) + 'T120000', end: ymd(inDays(i % 60)) + 'T130000' })));
{
  const c0 = g.calls, b0 = g.batchCalls;
  const j = await (await call('/gcal/sync', { method: 'POST', body: { feed: FEED } })).json();
  ok(j.results[0].status === 'ok', '700 Termine ok');
  ok(g.batchCalls - b0 === 15, 'Batches: ' + (g.batchCalls - b0));
  ok(g.calls - c0 < 50, 'Unteranfragen: ' + (g.calls - c0));
  ok([...g.cals['cal1@group.calendar.google.com'].values()].filter(e => e.status === 'confirmed').length === 700, '700 aktiv');
}
// ── 9. zweites Konto, gleiches Konto erneut ──
{
  await connect('code2');
  ok(JSON.parse(kv.get('gcalidx:' + FEED)).length === 2, 'zweites Konto');
  await connect('code1');
  ok(JSON.parse(kv.get('gcalidx:' + FEED)).length === 2, 'gleiches Konto nicht doppelt');
  ok(!g.cals['cal3@group.calendar.google.com'], 'kein dritter Kalender');
}
// ── 10. Rechte abgewählt / abgebrochen ──
{
  g.grantedScope = 'openid email';
  const cb = await connect('code3');
  ok(cb.headers.get('Location').endsWith('gcal=rechte'), 'fehlende Kalenderrechte erkannt');
  g.grantedScope = null;
  const r = await call(`/gcal/start?feed=${FEED}&return=${encodeURIComponent(ORIGIN)}`);
  const state = new URL(r.headers.get('Location')).searchParams.get('state');
  const cb2 = await call(`/gcal/callback?error=access_denied&state=${encodeURIComponent(state)}`);
  ok(cb2.headers.get('Location').endsWith('gcal=abgebrochen'), 'abgebrochen');
  const bad = await call(`/gcal/start?feed=${FEED}&return=${encodeURIComponent('https://evil.example')}`);
  ok(bad.status === 400, 'fremde Rückkehradresse abgelehnt');
}
// ── 11. Zugriff in Google entzogen → reauth ──
{
  g.refreshInvalid = true;
  setFeed(FEED, [{ uid: 'z', title: 'Z', start: ymd(inDays(2)) + 'T100000', end: ymd(inDays(2)) + 'T110000' }]);
  const j = await (await call('/gcal/sync', { method: 'POST', body: { feed: FEED } })).json();
  ok(j.results.every(r => r.status === 'reauth'), 'reauth erkannt');
  const t0 = g.tokenCalls;
  await scheduledGcal(env, fakeFetch);
  ok(g.tokenCalls === t0, 'Cron versucht reauth nicht dauernd');
  g.refreshInvalid = false;
}
// ── 12. Neuer Link (rekey) ──
{
  setFeed(FEED2, [{ uid: 'z', title: 'Z', start: ymd(inDays(2)) + 'T100000', end: ymd(inDays(2)) + 'T110000' }]);
  const j = await (await call('/gcal/rekey', { method: 'POST', body: { from: FEED, to: FEED2 } })).json();
  ok(j.moved === 2 && !kv.has('gcalidx:' + FEED) && JSON.parse(kv.get('gcalidx:' + FEED2)).length === 2, 'umgezogen');
}
// ── 13. Trennen ──
{
  const st = await (await call(`/gcal/status?feed=${FEED2}`)).json();
  const a = st.links.find(l => l.email === 'a@example.org');
  // a hat err=reauth, aber Refresh geht wieder → Kalender wird gelöscht
  const j = await (await call('/gcal/disconnect', { method: 'POST', body: { feed: FEED2, link: a.id } })).json();
  ok(j.removed === 1, 'getrennt');
  ok(!g.cals['cal1@group.calendar.google.com'], 'Kalender in Google gelöscht');
  ok(g.revoked.includes('RT-code1'), 'Zugriff widerrufen');
  const j2 = await (await call('/gcal/disconnect', { method: 'POST', body: { feed: FEED2, all: true } })).json();
  ok(j2.removed === 1 && !kv.has('gcalidx:' + FEED2), 'alle getrennt');
  ok([...kv.keys()].filter(k => k.startsWith('gcal')).length === 0, 'KV leer');
}
// ── 14. Worker-Einbindung ──
{
  const r = await worker.fetch(new Request('https://x.workers.dev/gcal/status?feed=' + FEED, { headers: { Origin: ORIGIN } }), {}, {});
  ok(r.status === 503, 'ohne Secrets 503');
  ok(typeof worker.scheduled === 'function', 'scheduled vorhanden');
  const h = await (await worker.fetch(new Request('https://x.workers.dev/health'), {}, {})).json();
  ok(h.gcal === false, 'health meldet gcal');
}

console.log(`${pass} ok, ${fail} Fehler`);
process.exit(fail ? 1 : 0);
