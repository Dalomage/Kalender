// Richtet die Secrets der Google-Kalender-Übertragung ein, ohne sie anzuzeigen.
//   node setup-gcal-secrets.mjs           → zeigt nur die (öffentliche) Client-ID aus der heruntergeladenen JSON
//   node setup-gcal-secrets.mjs --put     → setzt GOOGLE_CLIENT_SECRET (aus der JSON) und, falls noch nicht
//                                            vorhanden, einen zufälligen GCAL_KEY per `wrangler secret put`;
//                                            löscht danach die JSON-Datei
// Die JSON ist die Datei „JSON herunterladen“ der Google Cloud Console (client_secret_….json in Downloads).
import { readdirSync, statSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const CALLBACK = 'https://kalender-api.thunkdarts.workers.dev/gcal/callback';
const dir = join(homedir(), 'Downloads');
const files = readdirSync(dir)
  .filter(f => /^client_secret_.*\.json$/.test(f))
  .map(f => ({ f, t: statSync(join(dir, f)).mtimeMs }))
  .sort((a, b) => b.t - a.t);
if (!files.length) { console.error('Keine client_secret_….json in Downloads gefunden.'); process.exit(1); }
const path = join(dir, files[0].f);
const web = JSON.parse(readFileSync(path, 'utf8')).web;
if (!web?.client_id || !web?.client_secret) { console.error('Datei enthält keinen Web-Client.'); process.exit(1); }
console.log('Client-ID:', web.client_id);
console.log('Weiterleitung eingetragen:', (web.redirect_uris || []).includes(CALLBACK) ? 'ja' : 'NEIN');
if (!process.argv.includes('--put')) process.exit(0);

const env = { ...process.env };
delete env.XDG_CONFIG_HOME; // Kalender-Worker liegt im persönlichen Cloudflare-Konto
const wrangler = (args, input) => spawnSync('npx.cmd', ['wrangler', ...args], { cwd: import.meta.dirname, env, input, encoding: 'utf8', shell: true });

const put = (name, value) => {
  const r = wrangler(['secret', 'put', name], value + '\n');
  const ok = r.status === 0;
  console.log(`${name}: ${ok ? 'gesetzt' : 'FEHLER'}`);
  if (!ok) console.error((r.stderr || r.stdout || '').split(value).join('***').slice(-800));
  return ok;
};

const list = wrangler(['secret', 'list']);
const hasKey = list.status === 0 && /"name"\s*:\s*"GCAL_KEY"/.test(list.stdout || '');
let ok = put('GOOGLE_CLIENT_SECRET', web.client_secret);
if (hasKey) console.log('GCAL_KEY: schon vorhanden, bleibt unverändert');
else ok = put('GCAL_KEY', randomBytes(32).toString('base64')) && ok;
if (ok) { unlinkSync(path); console.log('JSON-Datei gelöscht.'); }
process.exit(ok ? 0 : 1);
