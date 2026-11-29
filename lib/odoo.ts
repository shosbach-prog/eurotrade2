import 'server-only';

/**
 * Odoo-19-Client.
 *
 * Standard ist die neue JSON-2-API von Odoo 19:
 *   POST {ODOO_URL}/json/2/{model}/{method}
 *   Authorization: bearer {ODOO_API_KEY} · X-Odoo-Database: {ODOO_DB}
 *   Body: { ids?, context?, ...benannte Argumente }  → Antwort: Rückgabewert der Methode als JSON
 * Ausweichweg (ODOO_API=jsonrpc): klassisches /jsonrpc execute_kw – braucht zusätzlich ODOO_USER (Login).
 *
 * .env:
 *   ODOO_URL=https://firma.odoo.com   ODOO_DB=firma   ODOO_API_KEY=…   (ODOO_USER=login@firma.de für jsonrpc)
 */

export type OdooConfig = { url: string; db: string; key: string; user: string; api: 'json2' | 'jsonrpc' };

export function odooConfig(): OdooConfig | null {
  const url = (process.env.ODOO_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.ODOO_API_KEY ?? '').trim();
  if (!url || !key) return null;
  // Odoo.sh: Datenbankname steht im Odoo.sh-Dashboard (z. B. firma-main-1234567); leer = Server wählt die Datenbank über die Domain
  const db = (process.env.ODOO_DB ?? '').trim();
  const api = (process.env.ODOO_API ?? 'json2').trim().toLowerCase() === 'jsonrpc' ? 'jsonrpc' : 'json2';
  return { url, db, key, user: (process.env.ODOO_USER ?? '').trim(), api };
}
export const odooEnabled = () => odooConfig() !== null && (process.env.ODOO_SYNC ?? 'on').toLowerCase() !== 'off';

/** Geheimnisse (API-Schlüssel) aus Texten entfernen, bevor sie angezeigt oder protokolliert werden */
export function redact(text: string) {
  let t = String(text ?? '');
  for (const s of [process.env.ODOO_API_KEY, process.env.ODOO_WEBHOOK_KEY]) if (s && s.trim().length >= 6) t = t.split(s.trim()).join('••••••••');
  return t.replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1••••••••').replace(/(key=)[A-Za-z0-9]{12,}/g, '$1••••••••');
}
export class OdooError extends Error {
  constructor(message: string, public status = 0, public odooName = '') { super(redact(message)); }
}

type Kw = Record<string, unknown> & { ids?: number[]; context?: Record<string, unknown> };
const TIMEOUT = Number(process.env.ODOO_TIMEOUT_MS ?? 30000);

async function post(url: string, headers: Record<string, string>, body: unknown) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json', 'User-Agent': 'euro-trade-shop', ...headers }, body: JSON.stringify(body), signal: ctl.signal, cache: 'no-store' });
    const text = await r.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* HTML-Fehlerseite */ }
    return { r, data, text };
  } catch (e: any) {
    throw new OdooError(e?.name === 'AbortError' ? `Odoo antwortet nicht (Zeitüberschreitung nach ${TIMEOUT / 1000} s)` : `Odoo nicht erreichbar: ${e?.message ?? e}`);
  } finally { clearTimeout(t); }
}

/* ---------- JSON-2 ---------- */
async function callJson2(c: OdooConfig, model: string, method: string, kw: Kw) {
  const headers: Record<string, string> = { Authorization: `bearer ${c.key}` };
  if (c.db) headers['X-Odoo-Database'] = c.db;
  const { r, data, text } = await post(`${c.url}/json/2/${encodeURIComponent(model)}/${encodeURIComponent(method)}`, headers, kw);
  if (r.ok) return data;
  const msg = data?.message || data?.error?.message || text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) || r.statusText;
  if (r.status === 401 || r.status === 403) throw new OdooError(`Odoo: Zugriff verweigert (${r.status}) – API-Schlüssel/Datenbank prüfen. ${msg}`, r.status, data?.name);
  if (r.status === 404 && !data) throw new OdooError(`Odoo: ${model}.${method} nicht gefunden (404) – ist es eine Odoo-19-Datenbank und das Modul installiert? Sonst ODOO_API=jsonrpc setzen.`, 404);
  throw new OdooError(`Odoo ${model}.${method}: ${msg}`, r.status, data?.name);
}

/* ---------- JSON-RPC (Ausweichweg) ---------- */
let uidCache: { key: string; uid: number } | null = null;
async function rpc(c: OdooConfig, service: string, method: string, args: unknown[]) {
  const { r, data, text } = await post(`${c.url}/jsonrpc`, {}, { jsonrpc: '2.0', method: 'call', id: Date.now(), params: { service, method, args } });
  if (!r.ok && !data) throw new OdooError(`Odoo /jsonrpc: HTTP ${r.status} ${text.slice(0, 200)}`, r.status);
  if (data?.error) throw new OdooError(`Odoo: ${data.error.data?.message || data.error.message}`, r.status, data.error.data?.name);
  return data?.result;
}
async function uid(c: OdooConfig) {
  const k = `${c.url}|${c.db}|${c.user}`;
  if (uidCache?.key === k) return uidCache.uid;
  if (!c.user) throw new OdooError('Für ODOO_API=jsonrpc wird ODOO_USER (Login-E-Mail) benötigt.');
  if (!c.db) throw new OdooError('Für ODOO_API=jsonrpc wird ODOO_DB benötigt.');
  const id = await rpc(c, 'common', 'authenticate', [c.db, c.user, c.key, {}]);
  if (!id) throw new OdooError('Odoo: Anmeldung fehlgeschlagen – ODOO_USER/ODOO_API_KEY/ODOO_DB prüfen.', 401);
  uidCache = { key: k, uid: id };
  return id as number;
}
async function callJsonRpc(c: OdooConfig, model: string, method: string, kw: Kw) {
  const { ids, ...rest } = kw;
  return rpc(c, 'object', 'execute_kw', [c.db, await uid(c), c.key, model, method, ids ? [ids] : [], rest]);
}

/** Beliebige öffentliche Methode aufrufen (keine mit „_“ beginnenden Methoden – die sperrt Odoo) */
export async function odooCall<T = any>(model: string, method: string, kw: Kw = {}): Promise<T> {
  const c = odooConfig();
  if (!c) throw new OdooError('Odoo ist nicht eingerichtet (ODOO_URL / ODOO_API_KEY fehlen).');
  return (c.api === 'jsonrpc' ? callJsonRpc(c, model, method, kw) : callJson2(c, model, method, kw)) as Promise<T>;
}

/* ---------- Komfort ---------- */
export type Domain = (string | [string, string, unknown])[];
export const searchRead = <T = any>(model: string, domain: Domain, fields: string[], opts: { limit?: number; order?: string; context?: Record<string, unknown> } = {}) =>
  odooCall<T[]>(model, 'search_read', { domain, fields, ...opts });
export const read = <T = any>(model: string, ids: number[], fields: string[]) => (ids.length ? odooCall<T[]>(model, 'read', { ids, fields }) : Promise.resolve([] as T[]));
export async function create(model: string, vals: Record<string, unknown>, context?: Record<string, unknown>): Promise<number> {
  const r = await odooCall<number | number[]>(model, 'create', { vals_list: [vals], ...(context ? { context } : {}) });
  return Array.isArray(r) ? r[0] : r;
}
export const write = (model: string, ids: number[], vals: Record<string, unknown>) => odooCall<boolean>(model, 'write', { ids, vals });
export const action = (model: string, ids: number[], method: string, context?: Record<string, unknown>) => odooCall(model, method, { ids, ...(context ? { context } : {}) });

/** Link ins Odoo-Backend (Odoo 17.2+: /odoo/<modell>/<id>) */
export const backendUrl = (model: string, id: number) => `${odooConfig()?.url ?? ''}/odoo/${model}/${id}`;

/** Server-Version (ohne Anmeldung) + Anmeldetest */
export async function odooPing() {
  const c = odooConfig();
  if (!c) throw new OdooError('Odoo ist nicht eingerichtet.');
  let version = '';
  try {
    const { data } = await post(`${c.url}/web/webclient/version_info`, {}, { jsonrpc: '2.0', method: 'call', params: {} });
    version = data?.result?.server_version ?? '';
  } catch { /* Version ist nur Info */ }
  const ctx = await odooCall<Record<string, unknown>>('res.users', 'context_get');
  const mods = await searchRead<{ name: string }>('ir.module.module', [['name', 'in', ['sale_management', 'sale', 'crm', 'account']], ['state', '=', 'installed']], ['name']).catch(() => null);
  return { version, uid: ctx?.uid ?? null, lang: ctx?.lang ?? null, api: c.api, db: c.db, modules: mods ? mods.map((m) => m.name) : null };
}
