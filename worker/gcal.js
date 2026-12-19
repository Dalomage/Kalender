// Google-Kalender-Übertragung (2026-12-19)
// KalenderKaiser schreibt Termine direkt in einen eigenen Kalender im Google-Konto des Nutzers,
// damit sie ohne Zusatz-App im Handy-Kalender und dessen Widget erscheinen.
//
// Ablauf:
//   App → GET /gcal/start?feed=<token>&return=<origin>   → Google-Anmeldung (OAuth, offline)
//   Google → GET /gcal/callback?code&state              → Refresh-Token verschlüsselt in KV,
//                                                          eigener Kalender wird angelegt, erster Abgleich
//   App → POST /gcal/sync {feed[, force]}               → nach jeder Änderung (die App schreibt vorher
//                                                          die Abo-Datei icsFeeds/<token>)
//   Cron alle 15 Min.                                    → Abgleich aller Verbindungen (falls ein Aufruf fehlte)
//   App → GET /gcal/status?feed=                         → verbundene Google-Konten
//   App → POST /gcal/disconnect {feed, link|all}         → Kalender in Google löschen, Zugriff widerrufen
//   App → POST /gcal/rekey {from, to}                    → nach „Neuen Link erzeugen“
//
// Quelle der Termine ist die Abo-Datei (icsFeeds/<token>), die die App ohnehin pflegt. Der Feed-Token
// ist das Geheimnis: Wer ihn kennt, kann die Verbindung auslösen, abgleichen oder trennen – nie aber
// Termine in Google lesen. Der Zugriff gilt nur für Kalender, die diese App selbst angelegt hat
// (Scope calendar.app.created), nicht für die übrigen Google-Termine.
//
// KV (Binding RATE_LIMIT, eigene Präfixe):
//   gcalidx:<feed>          → ["<link>", …]
//   gcal:<feed>:<link>      → { rt (AES-GCM), cal, email, name, h, at, cnt, err }
//
// Secrets: GOOGLE_CLIENT_SECRET, GCAL_KEY (32 Byte, Base64). Variable: GOOGLE_CLIENT_ID.
// Free-Tarif: höchstens 50 Unteranfragen je Aufruf → Google-Batch (50 Änderungen je Anfrage) und Budget.

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE = 'https://oauth2.googleapis.com/revoke';
const CAL_API = 'https://www.googleapis.com/calendar/v3';
const BATCH_URL = 'https://www.googleapis.com/batch/calendar/v3';
const FIRESTORE_DOC = 'https://firestore.googleapis.com/v1/projects/kalender-fd0ad/databases/(default)/documents/icsFeeds/';
export const GCAL_SCOPE = 'https://www.googleapis.com/auth/calendar.app.created';
const SCOPES = `openid email ${GCAL_SCOPE}`;
const TOKEN_RE = /^[A-Za-z0-9]{32,64}$/;
const LINK_RE = /^[a-z0-9]{12,32}$/;
const STATE_MAX_AGE = 15 * 60 * 1000;
const KEEP_PAST_DAYS = 120;          // ältere Einzeltermine nicht übertragen
const MAX_LINKS_PER_FEED = 8;
const BATCH_SIZE = 50;
const SUBREQUEST_BUDGET = 45;        // Free-Tarif: 50 je Aufruf, etwas Reserve
const TZ = 'Europe/Berlin';

class BudgetExceeded extends Error {}

// ── kleine Helfer ─────────────────────────────────────────────
function b64uEnc(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDec(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
// schneller 53-Bit-Hash (cyrb53) – für Termin-IDs und Inhaltsvergleich, keine Sicherheitsfunktion
function cyrb53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}
// Google-Termin-IDs: Kleinbuchstaben a–v und Ziffern (base32hex) – genau das liefert toString(32)
export function googleEventId(uid) {
  return 'kk' + cyrb53(uid, 1).toString(32) + cyrb53(uid, 2).toString(32);
}
function randomId(len = 20) {
  const a = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const buf = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(buf, b => a[b % a.length]).join('');
}

async function keys(env) {
  if (!env.GCAL_KEY) throw new Error('GCAL_KEY fehlt');
  const raw = b64uDec(env.GCAL_KEY);
  if (raw.length < 32) throw new Error('GCAL_KEY zu kurz');
  const aes = await crypto.subtle.importKey('raw', raw.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const macRaw = await crypto.subtle.digest('SHA-256', new Uint8Array([...raw, ...new TextEncoder().encode('kk-gcal-state')]));
  const mac = await crypto.subtle.importKey('raw', macRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  return { aes, mac };
}
async function encrypt(env, text) {
  const { aes } = await keys(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, new TextEncoder().encode(text));
  return b64uEnc(iv) + '.' + b64uEnc(ct);
}
async function decrypt(env, blob) {
  const { aes } = await keys(env);
  const [iv, ct] = String(blob).split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDec(iv) }, aes, b64uDec(ct));
  return new TextDecoder().decode(pt);
}
export async function signState(env, obj) {
  const { mac } = await keys(env);
  const payload = b64uEnc(new TextEncoder().encode(JSON.stringify(obj)));
  const sig = await crypto.subtle.sign('HMAC', mac, new TextEncoder().encode(payload));
  return payload + '.' + b64uEnc(sig);
}
export async function verifyState(env, state, now = Date.now()) {
  const [payload, sig] = String(state || '').split('.');
  if (!payload || !sig) return null;
  const { mac } = await keys(env);
  let ok = false;
  try { ok = await crypto.subtle.verify('HMAC', mac, b64uDec(sig), new TextEncoder().encode(payload)); } catch { ok = false; }
  if (!ok) return null;
  let obj;
  try { obj = JSON.parse(new TextDecoder().decode(b64uDec(payload))); } catch { return null; }
  if (!obj || typeof obj.t !== 'number' || now - obj.t > STATE_MAX_AGE || obj.t > now + 60000) return null;
  return obj;
}

// Unteranfragen zählen (Free-Tarif-Grenze)
function budgetFetch(fetchFn, budget) {
  return (url, init) => {
    if (budget.left <= 0) throw new BudgetExceeded('Unteranfragen-Budget erschöpft');
    budget.left--;
    return fetchFn(url, init);
  };
}

// ── Abo-Datei lesen ───────────────────────────────────────────
export async function fetchFeedDoc(token, fx) {
  const res = await fx(FIRESTORE_DOC + token, { headers: { Referer: 'https://kalenderkaiser.pages.dev/' } });
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error('Firestore ' + res.status);
  const doc = await res.json();
  const ics = doc?.fields?.ics?.stringValue;
  if (typeof ics !== 'string' || !ics.startsWith('BEGIN:VCALENDAR')) return null;
  return { ics, hash: doc?.fields?.hash?.stringValue || String(cyrb53(ics)) };
}

// ── ICS (aus eventsToIcs der App) → Google-Termine ────────────
function icsUnescape(v) {
  return v.replace(/\\([\\;,nN])/g, (m, c) => (c === 'n' || c === 'N' ? '\n' : c));
}
function parseIcsDate(prop) {
  const val = prop.value.trim();
  if (/VALUE=DATE(?:;|$)/.test(prop.params) || /^\d{8}$/.test(val)) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(val);
    return m ? { date: `${m[1]}-${m[2]}-${m[3]}` } : null;
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(val);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  return m[7] ? { dateTime: iso + 'Z', timeZone: TZ } : { dateTime: iso, timeZone: TZ };
}
function plusOneDay(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
export function parseIcs(ics) {
  const lines = String(ics).replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const out = { name: '', events: [] };
  let cur = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = {}; continue; }
    if (line === 'END:VEVENT') { if (cur) out.events.push(cur); cur = null; continue; }
    const i = line.indexOf(':');
    if (i < 0) continue;
    const head = line.slice(0, i);
    const value = line.slice(i + 1);
    const j = head.indexOf(';');
    const name = (j < 0 ? head : head.slice(0, j)).toUpperCase();
    const params = j < 0 ? '' : head.slice(j + 1);
    if (!cur) { if (name === 'X-WR-CALNAME') out.name = icsUnescape(value); continue; }
    cur[name] = { value, params };
  }
  return out;
}
// Liefert Map<googleId, eventBody>; jedes Body trägt einen Inhalts-Hash in extendedProperties.private.kk
export function icsToGoogle(ics, now = Date.now()) {
  const parsed = parseIcs(ics);
  const cutoff = new Date(now - KEEP_PAST_DAYS * 86400000).toISOString().slice(0, 10);
  const map = new Map();
  for (const ev of parsed.events) {
    if (!ev.UID || !ev.DTSTART) continue;
    const start = parseIcsDate(ev.DTSTART);
    if (!start) continue;
    let end = ev.DTEND ? parseIcsDate(ev.DTEND) : null;
    if (start.date) {
      if (!end?.date || end.date <= start.date) end = { date: plusOneDay(start.date) };
    } else if (!end?.dateTime || end.dateTime < start.dateTime) {
      end = { ...start };
    }
    const rrule = ev.RRULE ? 'RRULE:' + ev.RRULE.value.trim() : '';
    if (!rrule && (end.date || end.dateTime.slice(0, 10)) < cutoff) continue;
    const body = {
      summary: icsUnescape(ev.SUMMARY?.value || '').slice(0, 1000) || '(ohne Titel)',
      start,
      end,
    };
    if (ev.LOCATION) body.location = icsUnescape(ev.LOCATION.value).slice(0, 1000);
    if (ev.DESCRIPTION) body.description = icsUnescape(ev.DESCRIPTION.value).slice(0, 8000);
    if (rrule) body.recurrence = [rrule];
    const kk = cyrb53(JSON.stringify(body)).toString(32);
    const id = googleEventId(ev.UID.value.trim());
    map.set(id, { id, ...body, status: 'confirmed', extendedProperties: { private: { kk } } });
  }
  return { name: parsed.name, events: map };
}

// ── Google-Batch ──────────────────────────────────────────────
export function buildBatch(ops, boundary) {
  let body = '';
  ops.forEach((op, k) => {
    body += `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <op${k}>\r\n\r\n`;
    body += `${op.method} /calendar/v3${op.path} HTTP/1.1\r\n`;
    if (op.body) body += `Content-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(op.body)}\r\n`;
    else body += '\r\n';
  });
  return body + `--${boundary}--\r\n`;
}
export function parseBatch(text, contentType, n) {
  const out = new Array(n).fill(0);
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  if (!m) return out;
  for (const part of String(text).split('--' + (m[1] || m[2]))) {
    const id = /Content-ID:\s*<response-op(\d+)>/i.exec(part);
    const st = /HTTP\/1\.[01] (\d{3})/.exec(part);
    if (id && st && +id[1] < n) out[+id[1]] = +st[1];
  }
  return out;
}
async function runOps(ops, accessToken, fx) {
  const statuses = [];
  for (let i = 0; i < ops.length; i += BATCH_SIZE) {
    const chunk = ops.slice(i, i + BATCH_SIZE);
    const boundary = 'kk_batch_' + randomId(12);
    const res = await fx(BATCH_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/mixed; boundary=${boundary}` },
      body: buildBatch(chunk, boundary),
    });
    if (!res.ok) { statuses.push(...chunk.map(() => res.status)); continue; }
    statuses.push(...parseBatch(await res.text(), res.headers.get('Content-Type'), chunk.length));
  }
  return statuses;
}

// ── Google-API ────────────────────────────────────────────────
async function tokenRequest(params, fx) {
  const res = await fx(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const j = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, ...j };
}
async function refreshAccess(env, rec, fx) {
  const rt = await decrypt(env, rec.rt);
  const j = await tokenRequest({
    grant_type: 'refresh_token', refresh_token: rt,
    client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
  }, fx);
  if (j.ok && j.access_token) return j.access_token;
  if (j.error === 'invalid_grant' || j.error === 'unauthorized_client') return { reauth: true };
  throw new Error('Google-Token ' + (j.error || j.status));
}
async function listEvents(calId, at, fx) {
  const map = new Map();
  let page = '';
  do {
    const q = new URLSearchParams({ maxResults: '2500', showDeleted: 'true', fields: 'nextPageToken,items(id,status,extendedProperties)' });
    if (page) q.set('pageToken', page);
    const res = await fx(`${CAL_API}/calendars/${encodeURIComponent(calId)}/events?${q}`, { headers: { Authorization: `Bearer ${at}` } });
    if (res.status === 404 || res.status === 410) return null;
    if (!res.ok) throw new Error('Google-Termine ' + res.status);
    const j = await res.json();
    for (const it of j.items || []) map.set(it.id, { status: it.status, kk: it.extendedProperties?.private?.kk || '' });
    page = j.nextPageToken || '';
  } while (page);
  return map;
}
async function createCalendar(name, at, fx) {
  const res = await fx(`${CAL_API}/calendars`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      summary: name || 'KalenderKaiser',
      description: 'Aus KalenderKaiser übertragen. Bitte Termine in KalenderKaiser ändern, Änderungen hier werden überschrieben.',
      timeZone: TZ,
    }),
  });
  if (!res.ok) throw new Error('Google-Kalender anlegen ' + res.status);
  return (await res.json()).id;
}
async function calendarExists(calId, at, fx) {
  const res = await fx(`${CAL_API}/calendars/${encodeURIComponent(calId)}?fields=id`, { headers: { Authorization: `Bearer ${at}` } });
  return res.ok;
}

// ── KV ────────────────────────────────────────────────────────
const recKey = (feed, link) => `gcal:${feed}:${link}`;
const idxKey = feed => `gcalidx:${feed}`;
async function getIndex(env, feed) {
  const v = await env.RATE_LIMIT.get(idxKey(feed));
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.filter(x => LINK_RE.test(x)) : []; } catch { return []; }
}
async function putIndex(env, feed, links) {
  if (links.length) await env.RATE_LIMIT.put(idxKey(feed), JSON.stringify(links));
  else await env.RATE_LIMIT.delete(idxKey(feed));
}
async function getRec(env, feed, link) {
  const v = await env.RATE_LIMIT.get(recKey(feed, link));
  try { return v ? JSON.parse(v) : null; } catch { return null; }
}
const putRec = (env, feed, link, rec) => env.RATE_LIMIT.put(recKey(feed, link), JSON.stringify(rec));

// ── Abgleich einer Verbindung ─────────────────────────────────
export async function syncLink(env, feed, link, rec, opts) {
  const { fx, force = false, now = Date.now() } = opts;
  const doc = opts.feedDoc !== undefined ? opts.feedDoc : await fetchFeedDoc(feed, fx);
  if (!doc) { rec.err = 'nofeed'; await putRec(env, feed, link, rec); return { status: 'nofeed' }; }
  if (!force && rec.h === doc.hash && !rec.err) return { status: 'unchanged' };
  if (!force && rec.err === 'reauth') return { status: 'reauth' }; // erst nach neuer Anmeldung wieder versuchen
  let at = opts.accessToken;
  if (!at) {
    at = await refreshAccess(env, rec, fx);
    if (at?.reauth) { rec.err = 'reauth'; await putRec(env, feed, link, rec); return { status: 'reauth' }; }
  }
  const existing = await listEvents(rec.cal, at, fx);
  if (!existing) { rec.err = 'nocal'; await putRec(env, feed, link, rec); return { status: 'nocal' }; }
  const { events: desired } = icsToGoogle(doc.ics, now);
  const base = `/calendars/${encodeURIComponent(rec.cal)}/events`;
  const ops = [];
  for (const [id, ev] of desired) {
    const ex = existing.get(id);
    if (!ex) ops.push({ method: 'POST', path: base, body: ev });
    else if (ex.kk !== ev.extendedProperties.private.kk || ex.status === 'cancelled') ops.push({ method: 'PUT', path: `${base}/${id}`, body: ev });
  }
  for (const [id, ex] of existing) {
    if (!desired.has(id) && ex.kk && ex.status !== 'cancelled') ops.push({ method: 'DELETE', path: `${base}/${id}` });
  }
  let failed = 0;
  if (ops.length) {
    const st = await runOps(ops, at, fx);
    // Einfügen mit bereits vergebener ID (409) → als Aktualisierung wiederholen
    const retry = [];
    ops.forEach((op, k) => {
      if (op.method === 'POST' && st[k] === 409) retry.push({ method: 'PUT', path: `${base}/${op.body.id}`, body: op.body });
      else if (!(st[k] >= 200 && st[k] < 300) && !(op.method === 'DELETE' && (st[k] === 404 || st[k] === 410))) failed++;
    });
    if (retry.length) {
      const st2 = await runOps(retry, at, fx);
      failed += st2.filter(s => !(s >= 200 && s < 300)).length;
    }
  }
  rec.h = failed ? '' : doc.hash;
  rec.at = now;
  rec.cnt = desired.size;
  rec.err = failed ? 'partial' : null;
  await putRec(env, feed, link, rec);
  return { status: failed ? 'partial' : 'ok', changed: ops.length, failed };
}

export async function syncFeedLinks(env, feed, { fx, force = false, now = Date.now() }) {
  const links = await getIndex(env, feed);
  if (!links.length) return { linked: false };
  let feedDoc;
  const results = [];
  for (const link of links) {
    const rec = await getRec(env, feed, link);
    if (!rec) continue;
    if (feedDoc === undefined) feedDoc = await fetchFeedDoc(feed, fx);
    try {
      results.push({ link, ...(await syncLink(env, feed, link, rec, { fx, force, now, feedDoc })) });
    } catch (err) {
      if (err instanceof BudgetExceeded) { results.push({ link, status: 'later' }); break; }
      console.error('gcal sync', link, err?.message);
      results.push({ link, status: 'error' });
    }
  }
  return { linked: true, results };
}

// Cron: alle Verbindungen abgleichen (unveränderte kosten nur eine Firestore-Abfrage)
export async function scheduledGcal(env, fetchFn = fetch) {
  if (!env.RATE_LIMIT || !env.GCAL_KEY) return;
  const budget = { left: SUBREQUEST_BUDGET };
  const fx = budgetFetch(fetchFn, budget);
  let cursor;
  do {
    const page = await env.RATE_LIMIT.list({ prefix: 'gcalidx:', cursor });
    for (const k of page.keys) {
      if (budget.left < 4) return;
      const feed = k.name.slice('gcalidx:'.length);
      if (!TOKEN_RE.test(feed)) continue;
      try { await syncFeedLinks(env, feed, { fx }); }
      catch (err) { if (err instanceof BudgetExceeded) return; console.error('gcal cron', err?.message); }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

// ── HTTP ──────────────────────────────────────────────────────
function page(title, text, status = 200) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return new Response(`<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.25rem">${esc(title)}</h1><p>${esc(text)}</p><p><a href="https://kalenderkaiser.pages.dev/">Zurück zu KalenderKaiser</a></p></body></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
}
function backTo(ret, result) {
  return new Response(null, { status: 302, headers: { Location: `${ret}/?gcal=${encodeURIComponent(result)}`, 'Cache-Control': 'no-store' } });
}
function decodeIdTokenEmail(idToken) {
  try {
    const p = JSON.parse(new TextDecoder().decode(b64uDec(String(idToken).split('.')[1])));
    return p.email_verified === false ? '' : String(p.email || '').slice(0, 200);
  } catch { return ''; }
}

export async function handleGcal(request, env, ctx, helpers) {
  const { origin, isAllowedOrigin, json, fetchFn = fetch } = helpers;
  const url = new URL(request.url);
  const path = url.pathname;
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GCAL_KEY || !env.RATE_LIMIT) {
    return path === '/gcal/callback' || path === '/gcal/start'
      ? page('Noch nicht eingerichtet', 'Die Google-Verbindung ist auf dem Server noch nicht eingerichtet.', 503)
      : json({ error: 'Google-Verbindung nicht eingerichtet' }, { status: 503 }, origin);
  }
  const redirectUri = `${url.origin}/gcal/callback`;

  if (path === '/gcal/start' && request.method === 'GET') {
    const feed = url.searchParams.get('feed') || '';
    const ret = (url.searchParams.get('return') || '').replace(/\/+$/, '');
    if (!TOKEN_RE.test(feed) || !isAllowedOrigin(ret)) return page('Ungültiger Aufruf', 'Bitte die Verbindung in KalenderKaiser neu starten.', 400);
    const state = await signState(env, { f: feed, r: ret, t: Date.now(), n: randomId(10) });
    const q = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code',
      scope: SCOPES, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state,
    });
    return new Response(null, { status: 302, headers: { Location: `${GOOGLE_AUTH}?${q}`, 'Cache-Control': 'no-store' } });
  }

  if (path === '/gcal/callback' && request.method === 'GET') {
    const st = await verifyState(env, url.searchParams.get('state'));
    if (!st || !TOKEN_RE.test(st.f) || !isAllowedOrigin(st.r)) return page('Link abgelaufen', 'Bitte die Verbindung in KalenderKaiser neu starten.', 400);
    if (url.searchParams.get('error') || !url.searchParams.get('code')) return backTo(st.r, 'abgebrochen');
    const budget = { left: SUBREQUEST_BUDGET };
    const fx = budgetFetch(fetchFn, budget);
    const tok = await tokenRequest({
      code: url.searchParams.get('code'), client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri, grant_type: 'authorization_code',
    }, fx);
    if (!tok.ok || !tok.access_token) return backTo(st.r, 'fehler');
    if (!String(tok.scope || '').split(' ').includes(GCAL_SCOPE)) return backTo(st.r, 'rechte');
    if (!tok.refresh_token) return backTo(st.r, 'fehler');
    const feedDoc = await fetchFeedDoc(st.f, fx);
    if (!feedDoc) return backTo(st.r, 'kein-abo');
    const email = decodeIdTokenEmail(tok.id_token);
    const name = parseIcs(feedDoc.ics).name || 'KalenderKaiser';
    // gleiches Google-Konto erneut verbunden → Verbindung und Kalender weiterverwenden
    const links = await getIndex(env, st.f);
    let link = null, rec = null;
    for (const l of links) {
      const r = await getRec(env, st.f, l);
      if (r && email && r.email === email) { link = l; rec = r; break; }
    }
    if (!link && links.length >= MAX_LINKS_PER_FEED) return backTo(st.r, 'zu-viele');
    let cal = rec?.cal && (await calendarExists(rec.cal, tok.access_token, fx)) ? rec.cal : null;
    if (!cal) cal = await createCalendar(name, tok.access_token, fx);
    link = link || randomId(20);
    rec = { rt: await encrypt(env, tok.refresh_token), cal, email, name, h: '', at: 0, cnt: 0, err: null };
    await putRec(env, st.f, link, rec);
    if (!links.includes(link)) await putIndex(env, st.f, [...links, link]);
    const work = syncLink(env, st.f, link, rec, { fx, force: true, feedDoc, accessToken: tok.access_token })
      .catch(err => console.error('gcal erster Abgleich', err?.message));
    if (ctx?.waitUntil) ctx.waitUntil(work); else await work;
    return backTo(st.r, 'ok');
  }

  // Ab hier: Aufrufe der App (CORS)
  if (!isAllowedOrigin(origin)) return json({ error: 'forbidden' }, { status: 403 }, origin);

  if (path === '/gcal/status' && request.method === 'GET') {
    const feed = url.searchParams.get('feed') || '';
    if (!TOKEN_RE.test(feed)) return json({ error: 'feed' }, { status: 400 }, origin);
    const links = [];
    for (const l of await getIndex(env, feed)) {
      const r = await getRec(env, feed, l);
      if (r) links.push({ id: l, email: r.email || '', at: r.at || 0, cnt: r.cnt || 0, err: r.err || null });
    }
    return json({ links }, { headers: { 'Cache-Control': 'no-store' } }, origin);
  }

  if (request.method !== 'POST') return json({ error: 'not found' }, { status: 404 }, origin);
  const body = await request.json().catch(() => ({}));

  if (path === '/gcal/sync') {
    const feed = String(body.feed || '');
    if (!TOKEN_RE.test(feed)) return json({ error: 'feed' }, { status: 400 }, origin);
    const budget = { left: SUBREQUEST_BUDGET };
    const r = await syncFeedLinks(env, feed, { fx: budgetFetch(fetchFn, budget), force: body.force === true });
    return json(r, { headers: { 'Cache-Control': 'no-store' } }, origin);
  }

  if (path === '/gcal/disconnect') {
    const feed = String(body.feed || '');
    if (!TOKEN_RE.test(feed)) return json({ error: 'feed' }, { status: 400 }, origin);
    const links = await getIndex(env, feed);
    const targets = body.all === true ? links : links.filter(l => l === body.link);
    const fx = budgetFetch(fetchFn, { left: SUBREQUEST_BUDGET });
    for (const l of targets) {
      const rec = await getRec(env, feed, l);
      if (rec) {
        try {
          const at = await refreshAccess(env, rec, fx);
          if (typeof at === 'string') {
            if (body.removeCalendar !== false) await fx(`${CAL_API}/calendars/${encodeURIComponent(rec.cal)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${at}` } });
            await fx(`${GOOGLE_REVOKE}?token=${encodeURIComponent(await decrypt(env, rec.rt))}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
          }
        } catch (err) { console.error('gcal trennen', err?.message); }
      }
      await env.RATE_LIMIT.delete(recKey(feed, l));
    }
    await putIndex(env, feed, links.filter(l => !targets.includes(l)));
    return json({ ok: true, removed: targets.length }, {}, origin);
  }

  if (path === '/gcal/rekey') {
    const from = String(body.from || ''), to = String(body.to || '');
    if (!TOKEN_RE.test(from) || !TOKEN_RE.test(to) || from === to) return json({ error: 'feed' }, { status: 400 }, origin);
    const links = await getIndex(env, from);
    if (!links.length) return json({ ok: true, moved: 0 }, {}, origin);
    // nur wenn das neue Abo wirklich existiert (die App hat es eben angelegt)
    const fx = budgetFetch(fetchFn, { left: SUBREQUEST_BUDGET });
    if (!(await fetchFeedDoc(to, fx))) return json({ error: 'neues Abo fehlt' }, { status: 409 }, origin);
    const dest = await getIndex(env, to);
    for (const l of links) {
      const rec = await getRec(env, from, l);
      if (rec) { rec.h = ''; await putRec(env, to, l, rec); if (!dest.includes(l)) dest.push(l); }
      await env.RATE_LIMIT.delete(recKey(from, l));
    }
    await putIndex(env, to, dest);
    await putIndex(env, from, []);
    return json({ ok: true, moved: links.length }, {}, origin);
  }

  return json({ error: 'not found' }, { status: 404 }, origin);
}
