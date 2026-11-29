import 'server-only';
import crypto from 'node:crypto';
import path from 'node:path';
import { STATUS, DATA, addHistory, draftOffer, fileCustomers, getInquiry, listAccessRequests, listInquiries, readJSON, saveAccessRequests, saveInquiry, saveCustomers, writeJSON, type AccessRequest, type Inquiry, type OdooInvoice, type Status } from './store';
import { OdooError, action, backendUrl, create, odooCall, odooConfig, odooEnabled, read, searchRead, write } from './odoo';

/**
 * Abgleich Shop ⇄ Odoo 19
 *   Shop → Odoo: Kunden (res.partner), Anfragen/Angebote (sale.order inkl. Positionen), Statuswechsel, Website-Anfragen als CRM-Leads (crm.lead)
 *   Odoo → Shop: Auftragsstatus, Lieferstatus, Rechnungen + Zahlstatus (Odoo ist führend für Rechnungen)
 */

/* ---------- Zustand / Protokoll ---------- */
type OdooState = { since?: string; lastSync?: string | null; lastResult?: string | null; log: { date: string; text: string; error?: boolean }[]; products?: Record<string, number> };
const STATE = path.join(DATA, 'odoo.json');
export const odooState = (): OdooState => readJSON<OdooState>(STATE, { log: [] });
function saveState(patch: Partial<OdooState>) { writeJSON(STATE, { ...odooState(), ...patch }); }
export function odooLog(text: string, error = false) {
  const s = odooState();
  s.log = [{ date: new Date().toISOString(), text: text.slice(0, 500), error }, ...(s.log ?? [])].slice(0, 60);
  writeJSON(STATE, s);
  if (error) console.error('[odoo]', text);
}
/** Ab wann Website-Anfragen als Leads übertragen werden (ältere bleiben im Shop) */
function since() {
  const s = odooState(); if (s.since) return s.since;
  // erster Kontakt mit Odoo: Anfragen der letzten 24 h mitnehmen (oder ab ODOO_LEADS_SINCE=JJJJ-MM-TT)
  const env = process.env.ODOO_LEADS_SINCE; const v = env && !isNaN(Date.parse(env)) ? new Date(env).toISOString() : new Date(Date.now() - 864e5).toISOString();
  saveState({ since: v }); return v;
}

/* ---------- Hilfen ---------- */
const sha = (x: unknown) => crypto.createHash('sha1').update(JSON.stringify(x)).digest('hex').slice(0, 16);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const html = (s: string) => esc(s).replace(/\n/g, '<br>');
const many2one = (v: unknown): number | null => (Array.isArray(v) ? Number(v[0]) : typeof v === 'number' ? v : null);
const cache = new Map<string, number>();

async function countryId(code = 'DE') {
  const k = `country:${code}`;
  if (cache.has(k)) return cache.get(k)!;
  const r = await searchRead<{ id: number }>('res.country', [['code', '=', code]], ['id'], { limit: 1 });
  if (r[0]) cache.set(k, r[0].id);
  return r[0]?.id ?? null;
}
/** „44263 Dortmund“ → PLZ + Ort */
function splitCity(city = '') { const m = /^\s*(?:D-)?(\d{4,5})\s+(.+)$/.exec(city); return m ? { zip: m[1], city: m[2].trim() } : { zip: '', city: city.trim() }; }

/* ---------- Kunden → res.partner ---------- */
type PartnerIn = { name: string; company?: string; email?: string; phone?: string; street?: string; city?: string; ref?: string; vat?: string };
export async function upsertPartner(c: PartnerIn): Promise<number> {
  const email = (c.email ?? '').trim().toLowerCase();
  const addr = splitCity(c.city);
  const base: Record<string, unknown> = {};
  if (c.phone) base.phone = c.phone;
  if (c.street) base.street = c.street;
  if (addr.zip) base.zip = addr.zip;
  if (addr.city) base.city = addr.city;
  if (c.street || addr.city) { const cid = await countryId('DE'); if (cid) base.country_id = cid; }

  // vorhandenen Kontakt finden: Kundennummer (ref) oder E-Mail
  let found: { id: number; parent_id: unknown; ref: string | false }[] = [];
  if (c.ref) found = await searchRead('res.partner', [['ref', '=', c.ref]], ['id', 'parent_id', 'ref'], { limit: 1 });
  if (!found.length && email) found = await searchRead('res.partner', [['email', '=ilike', email]], ['id', 'parent_id', 'ref'], { limit: 1, order: 'id asc' });
  if (found.length) {
    const p = found[0];
    const vals: Record<string, unknown> = { ...base };
    if (c.ref && !p.ref) vals.ref = c.ref;
    if (Object.keys(vals).length) await write('res.partner', [p.id], vals);
    return p.id;
  }
  // neu: Firma + Ansprechpartner oder Privatperson
  if (c.company?.trim()) {
    let companyId: number;
    const co = await searchRead<{ id: number }>('res.partner', [['is_company', '=', true], ['name', '=ilike', c.company.trim()]], ['id'], { limit: 1 });
    companyId = co[0]?.id ?? await create('res.partner', { name: c.company.trim(), is_company: true, customer_rank: 1, ...base, ...(c.vat ? { vat: c.vat } : {}) });
    if (!c.name?.trim() || c.name.trim().toLowerCase() === c.company.trim().toLowerCase()) {
      if (email) await write('res.partner', [companyId], { email, ...(c.ref ? { ref: c.ref } : {}) });
      return companyId;
    }
    return create('res.partner', { name: c.name.trim(), parent_id: companyId, type: 'contact', email: email || false, customer_rank: 1, ...(c.ref ? { ref: c.ref } : {}), ...(c.phone ? { phone: c.phone } : {}) });
  }
  return create('res.partner', { name: (c.name || email || 'Shop-Kunde').trim(), email: email || false, customer_rank: 1, ...(c.ref ? { ref: c.ref } : {}), ...base });
}

/* ---------- Platzhalter-Produkte für Positionen ---------- */
const PRODUCTS = {
  textil: { code: 'ET-TEXTIL', name: 'Textil (Shop-Artikel)', type: 'consu' },
  deko: { code: 'ET-VEREDELUNG', name: 'Veredelung (Druck/Stick)', type: 'service' },
  versand: { code: 'ET-VERSAND', name: 'Versand', type: 'service' },
  rabatt: { code: 'ET-RABATT', name: 'Rabatt', type: 'service' },
} as const;
type Kind = keyof typeof PRODUCTS;
async function productId(kind: Kind) {
  const def = PRODUCTS[kind];
  const known = odooState().products?.[def.code];
  if (known) return known;
  const r = await searchRead<{ id: number }>('product.product', [['default_code', '=', def.code]], ['id'], { limit: 1 });
  let id = r[0]?.id;
  if (!id) {
    const tmpl = await create('product.template', { name: def.name, default_code: def.code, type: def.type, sale_ok: true, purchase_ok: false, list_price: 0 });
    const v = await searchRead<{ id: number }>('product.product', [['product_tmpl_id', '=', tmpl]], ['id'], { limit: 1 });
    id = v[0]?.id;
    odooLog(`Produkt „${def.name}“ (${def.code}) in Odoo angelegt`);
  }
  if (!id) throw new OdooError(`Produkt ${def.code} konnte nicht angelegt werden.`);
  saveState({ products: { ...(odooState().products ?? {}), [def.code]: id } });
  return id;
}
/** Shop-Artikel, die es in Odoo mit gleicher interner Referenz gibt, werden direkt verwendet */
async function productsBySku(skus: string[]) {
  const uniq = [...new Set(skus.filter(Boolean))];
  if (!uniq.length) return new Map<string, number>();
  const r = await searchRead<{ id: number; default_code: string }>('product.product', [['default_code', 'in', uniq]], ['id', 'default_code']).catch(() => []);
  return new Map(r.map((p) => [p.default_code, p.id]));
}
function lineKind(text: string): Kind {
  if (/^(Veredelung|Personalisierung|Mindermengen|Einricht|Digitalisier|Sieb|Film|Stick-?Programm)/i.test(text)) return 'deko';
  if (/rabatt/i.test(text)) return 'rabatt';
  if (/^versand/i.test(text)) return 'versand';
  return 'textil';
}

/* ---------- Anfrage → sale.order ---------- */
const PUSH_FROM: Status[] = (process.env.ODOO_PUSH_FROM ?? 'neu') === 'angebot' ? ['angebot', 'angenommen', 'bestellt', 'geliefert'] : ['neu', 'angebot', 'angenommen', 'bestellt', 'geliefert', 'abgelehnt'];
const fmtDate = (d: Date) => d.toISOString().slice(0, 10);

function orderPayload(i: Inquiry) {
  const o = i.offer ?? draftOffer(i);
  const lines = o.lines.filter((l) => l.qty > 0 || l.price !== 0).map((l) => ({ text: l.text, detail: l.detail ?? '', qty: l.qty || 1, price: l.price, kind: lineKind(l.text), sku: /^(?:MUSTER · )?([A-Z0-9][A-Z0-9.\-]{1,30})\s/.exec(l.text)?.[1] ?? '' }));
  if (o.shipping > 0) lines.push({ text: 'Versand', detail: '', qty: 1, price: o.shipping, kind: 'versand', sku: '' });
  return { lines, note: o.note ?? '', valid: o.sentAt ? fmtDate(new Date(new Date(o.sentAt).getTime() + o.validDays * 864e5)) : null };
}

/** Anfrage nach Odoo übertragen (anlegen oder aktualisieren) – idempotent */
export async function pushInquiry(no: string, opts: { force?: boolean } = {}) {
  const i = getInquiry(no);
  if (!i || !odooEnabled()) return null;
  since();
  if (!i.odoo?.orderId && !PUSH_FROM.includes(i.status ?? 'neu')) return null;
  if (!i.odoo?.orderId && i.status === 'abgelehnt') return null;
  const payload = orderPayload(i);
  const hash = sha({ payload, status: i.status, c: i.customer });
  if (!opts.force && i.odoo?.hash === hash && !i.odoo?.error) return i.odoo;
  const link = { ...(i.odoo ?? {}) } as NonNullable<Inquiry['odoo']>;
  try {
    const c = i.customer;
    link.partnerId = await upsertPartner({ name: c.name, company: c.company, email: c.email, phone: c.phone, street: c.street, city: c.city, ref: i.zugangscode ?? undefined });

    // vorhandenen Auftrag finden (auch nach Datenverlust: über die Kundenreferenz = Anfrage-Nr.)
    let order = link.orderId ? (await read<{ id: number; name: string; state: string }>('sale.order', [link.orderId], ['id', 'name', 'state']))[0] : undefined;
    if (!order) order = (await searchRead<{ id: number; name: string; state: string }>('sale.order', [['client_order_ref', '=', i.no]], ['id', 'name', 'state'], { limit: 1 }))[0];

    const bySku = await productsBySku(payload.lines.map((l) => l.sku));
    const lineVals = [];
    for (const l of payload.lines) {
      const pid = (l.kind === 'textil' && bySku.get(l.sku)) || await productId(l.kind);
      lineVals.push([0, 0, { product_id: pid, name: [l.text, l.detail].filter(Boolean).join('\n'), product_uom_qty: l.qty, price_unit: l.price }]);
    }
    const head: Record<string, unknown> = { partner_id: link.partnerId, client_order_ref: i.no, origin: `Shop ${i.no}` };
    if (payload.note) head.note = html(payload.note);
    if (payload.valid) head.validity_date = payload.valid;

    if (!order) {
      const id = await create('sale.order', { ...head, order_line: lineVals });
      order = (await read<{ id: number; name: string; state: string }>('sale.order', [id], ['id', 'name', 'state']))[0];
      addHistory(i, `In Odoo als ${order.name} angelegt`);
      odooLog(`${i.no} → Odoo ${order.name} angelegt`);
    } else if (['draft', 'sent'].includes(order.state)) {
      // Angebot noch offen: Kopf + alle Positionen aus dem Shop übernehmen
      await write('sale.order', [order.id], { ...head, order_line: [[5, 0, 0], ...lineVals] });
      odooLog(`${i.no} → Odoo ${order.name} aktualisiert`);
    } else if (link.hash && link.hash !== hash && sha(payload) !== link.payloadHash) {
      addHistory(i, `Odoo-Auftrag ${order.name} ist bereits bestätigt – geänderte Positionen bitte direkt in Odoo anpassen`);
    }

    // Status Shop → Odoo
    const st = i.status ?? 'neu';
    if (['angenommen', 'bestellt', 'geliefert'].includes(st) && ['draft', 'sent'].includes(order.state)) {
      await action('sale.order', [order.id], 'action_confirm');
      addHistory(i, `Odoo-Auftrag ${order.name} bestätigt`);
      order.state = 'sale';
    }
    if (st === 'abgelehnt' && ['draft', 'sent'].includes(order.state)) {
      await action('sale.order', [order.id], 'action_cancel', { disable_cancel_warning: true }).catch((e) => odooLog(`${order!.name} stornieren: ${e.message}`, true));
      order.state = 'cancel';
    }
    Object.assign(link, { orderId: order.id, orderName: order.name, state: order.state, hash, payloadHash: sha(payload), syncedAt: new Date().toISOString(), error: null });
  } catch (e: any) {
    link.error = e?.message ?? String(e);
    link.syncedAt = new Date().toISOString();
    odooLog(`${i.no}: ${link.error}`, true);
  }
  const fresh = getInquiry(no) ?? i;
  fresh.odoo = link;
  if (i.history !== fresh.history) fresh.history = [...(fresh.history ?? []), ...(i.history ?? []).filter((h) => !(fresh.history ?? []).some((x) => x.date === h.date && x.text === h.text))];
  saveInquiry(fresh, { fromOdoo: true });
  return link;
}

/* ---------- Odoo → Shop: Status, Lieferung, Rechnungen ---------- */
const ODOO_STATE: Record<string, string> = { draft: 'Angebot', sent: 'Angebot gesendet', sale: 'Auftrag', done: 'Gesperrt', cancel: 'Storniert' };
export const odooStateLabel = (s?: string | null) => (s ? ODOO_STATE[s] ?? s : '–');

export async function pullInquiry(no: string) {
  const i = getInquiry(no);
  if (!i?.odoo?.orderId || !odooEnabled()) return null;
  const link = i.odoo;
  try {
    const [o] = await read<any>('sale.order', [link.orderId!], ['name', 'state', 'invoice_ids', 'amount_total', 'invoice_status']);
    if (!o) { link.error = 'Auftrag in Odoo nicht mehr vorhanden'; link.orderId = null; saveInquiry(i, { fromOdoo: true }); return link; }
    // Lieferstatus gibt es nur mit installierter Lager-App
    const delivery = await read<any>('sale.order', [link.orderId!], ['delivery_status']).then((r) => r[0]?.delivery_status as string | undefined).catch(() => undefined);
    const moves = await read<any>('account.move', o.invoice_ids ?? [], ['name', 'state', 'move_type', 'payment_state', 'amount_total', 'amount_residual', 'invoice_date', 'invoice_date_due']);
    const invoices: OdooInvoice[] = [];
    for (const m of moves) {
      const prev = link.invoices?.find((x) => x.id === m.id);
      let url = prev?.url ?? null;
      if (m.state === 'posted' && !url) url = await odooCall<string>('account.move', 'get_portal_url', { ids: [m.id] }).then((u) => (u ? `${odooConfig()!.url}${u}` : null)).catch(() => null);
      invoices.push({ id: m.id, name: m.name || 'Entwurf', state: m.state, type: m.move_type, payment: m.payment_state, total: m.amount_total, residual: m.amount_residual, date: m.invoice_date || null, due: m.invoice_date_due || null, url });
      if (prev && prev.payment !== m.payment_state && ['paid', 'in_payment'].includes(m.payment_state)) addHistory(i, `Odoo: Rechnung ${m.name} ${m.payment_state === 'paid' ? 'bezahlt' : 'in Zahlung'}`);
      if (m.state === 'posted' && prev?.state !== 'posted') addHistory(i, `Odoo: ${m.move_type === 'out_refund' ? 'Gutschrift' : 'Rechnung'} ${m.name} gestellt`);
    }
    // Status Odoo → Shop
    const st = i.status ?? 'neu';
    let next: Status | null = null;
    if (o.state === 'sale' && ['neu', 'angebot'].includes(st)) next = 'angenommen';
    if (o.state === 'cancel' && st !== 'abgelehnt' && st !== 'geliefert') next = 'abgelehnt';
    if (delivery === 'full' && ['angenommen', 'bestellt'].includes(st)) next = 'geliefert';
    if (next) {
      i.status = next; addHistory(i, `Status aus Odoo: ${STATUS[next]}`);
      if (next === 'angenommen') i.acceptedAt ??= new Date().toISOString();
      if (next === 'geliefert') i.deliveredAt ??= new Date().toISOString();
    }
    Object.assign(link, { orderName: o.name, state: o.state, delivery: delivery ?? null, invoiceStatus: o.invoice_status ?? null, invoices, pulledAt: new Date().toISOString(), error: null });
    // Hash nachziehen, damit der Statuswechsel aus Odoo nicht zurückgeschrieben wird
    link.hash = sha({ payload: orderPayload(i), status: i.status, c: i.customer });
  } catch (e: any) {
    link.error = e?.message ?? String(e);
    odooLog(`${i.no} abrufen: ${link.error}`, true);
  }
  i.odoo = link;
  saveInquiry(i, { fromOdoo: true });
  return link;
}

/** Rechnung in Odoo aus dem Auftrag erzeugen (Odoo führt die Rechnung) – optional als Abschlag in % */
export async function createOdooInvoice(no: string, pct?: number) {
  const first = await pushInquiry(no, { force: true });
  if (!first?.orderId) throw new OdooError(first?.error ?? 'Auftrag konnte nicht nach Odoo übertragen werden.');
  const [o] = await read<any>('sale.order', [first.orderId], ['state', 'invoice_ids', 'name']);
  if (o.state !== 'sale') {
    await action('sale.order', [first.orderId], 'action_confirm');
    const i = getInquiry(no)!; addHistory(i, `Odoo-Auftrag ${o.name} bestätigt (für Rechnung)`); saveInquiry(i, { fromOdoo: true });
  }
  const ctx = { active_model: 'sale.order', active_ids: [first.orderId], active_id: first.orderId };
  const vals: Record<string, unknown> = pct ? { advance_payment_method: 'percentage', amount: pct } : { advance_payment_method: 'delivered' };
  const wiz = await create('sale.advance.payment.inv', vals, ctx);
  await odooCall('sale.advance.payment.inv', 'create_invoices', { ids: [wiz], context: ctx });
  const [after] = await read<any>('sale.order', [first.orderId], ['invoice_ids']);
  const newIds: number[] = (after.invoice_ids ?? []).filter((x: number) => !(o.invoice_ids ?? []).includes(x));
  if (!newIds.length) throw new OdooError('Odoo hat keine Rechnung erzeugt – gibt es abrechenbare Positionen? (Bei „Lieferung“-Abrechnung erst nach Lieferung.)');
  if ((process.env.ODOO_INVOICE_AUTOPOST ?? '').toLowerCase() === 'true') await action('account.move', newIds, 'action_post');
  const i = getInquiry(no)!; addHistory(i, `Rechnung in Odoo erstellt${pct ? ` (Abschlag ${pct} %)` : ''}`); saveInquiry(i, { fromOdoo: true });
  odooLog(`${no}: Rechnung in Odoo erstellt`);
  await pullInquiry(no);
  return { ids: newIds, url: backendUrl('account.move', newIds[0]) };
}

/* ---------- Website-Anfragen → CRM ---------- */
export async function pushLead(r: AccessRequest) {
  const kind = r.kind === 'preis' ? 'Preisanfrage' : 'Zugangsanfrage';
  const desc = [
    r.type && `Wir sind: ${r.type}`, r.category && `Kategorie: ${r.category}`, r.qty && `Menge: ${r.qty}`, r.deco && `Veredelung: ${r.deco}`,
    r.sample && 'Muster gewünscht', r.logoId && `Logo: ${(process.env.SHOP_URL ?? 'https://euro-trade.com').replace(/\/$/, '')}/api/upload/${r.logoId}?download (Admin-Login nötig)`,
    r.message && `\n${r.message}`,
  ].filter(Boolean).join('\n');
  const partnerId = await upsertPartner({ name: r.name, company: r.company, email: r.email, phone: r.phone }).catch(() => null);
  return create('crm.lead', {
    name: `${kind}: ${r.company || r.name}${r.category ? ` – ${r.category}` : ''}`,
    type: (process.env.ODOO_LEAD_TYPE ?? 'opportunity') === 'lead' ? 'lead' : 'opportunity',
    contact_name: r.name, partner_name: r.company || false, email_from: r.email, phone: r.phone || false,
    description: html(desc), ...(partnerId ? { partner_id: partnerId } : {}),
  });
}
export async function pushLeads() {
  if (!odooEnabled()) return 0;
  const from = since();
  const list = listAccessRequests();
  let n = 0;
  for (const r of list) {
    if (r.odooLeadId || r.date < from || (r.odooTries ?? 0) >= 5) continue;
    try { r.odooLeadId = await pushLead(r); n++; odooLog(`Lead „${r.company || r.name}“ → Odoo CRM`); }
    catch (e: any) { r.odooTries = (r.odooTries ?? 0) + 1; odooLog(`Lead ${r.email}: ${e.message}`, true); }
  }
  if (n || list.some((r) => r.odooTries)) saveAccessRequests(list, { fromOdoo: true });
  return n;
}

/* ---------- Shop-Kunden (Zugangscodes mit E-Mail) → Kontakte ---------- */
export async function pushCustomers() {
  if (!odooEnabled()) return 0;
  const list = fileCustomers();
  let n = 0;
  for (const c of list) {
    if (!c.email || c.pending || c.active === false) continue;
    const h = sha([c.name, c.email, c.code]);
    if (c.odooPartnerId && c.odooHash === h) continue;
    try { c.odooPartnerId = await upsertPartner({ name: c.name, email: c.email, ref: c.code }); c.odooHash = h; n++; }
    catch (e: any) { odooLog(`Kunde ${c.code}: ${e.message}`, true); }
  }
  if (n) saveCustomers(list);
  return n;
}

/* ---------- Gesamtabgleich (täglicher Lauf, Webhook, Admin-Knopf) ---------- */
let running: Promise<string> | null = null;
export function syncAll() {
  if (!odooEnabled()) return Promise.resolve('Odoo nicht eingerichtet');
  running ??= (async () => {
    let pushed = 0, pulled = 0, failed = 0;
    const customers = await pushCustomers().catch(() => 0);
    const cutoff = new Date(Date.now() - Number(process.env.ODOO_SYNC_DAYS ?? 120) * 864e5).toISOString();
    for (const i of listInquiries()) {
      if (i.date < cutoff && !i.odoo?.orderId) continue;
      const open = !i.odoo?.orderId || i.odoo.error || i.odoo.state !== 'cancel' && !(i.status === 'geliefert' && (i.odoo.invoices ?? []).length && (i.odoo.invoices ?? []).every((x) => x.state !== 'posted' || ['paid', 'reversed'].includes(x.payment)));
      if (!open) continue;
      const l = await pushInquiry(i.no).catch(() => null);
      if (l?.error) { failed++; continue; }
      if (l?.orderId) { pushed++; await pullInquiry(i.no); pulled++; }
    }
    const leads = await pushLeads().catch(() => 0);
    const res = `${pushed} Aufträge abgeglichen${failed ? `, ${failed} Fehler` : ''}${leads ? `, ${leads} neue Leads` : ''}${customers ? `, ${customers} Kunden` : ''}`;
    saveState({ lastSync: new Date().toISOString(), lastResult: res });
    return res;
  })().finally(() => { running = null; });
  return running;
}

/* ---------- sofort nach dem Speichern (entprellt, blockiert die Anfrage nicht) ---------- */
const timers = new Map<string, ReturnType<typeof setTimeout>>();
export function schedulePush(no: string) {
  if (!odooEnabled()) return;
  clearTimeout(timers.get(no));
  timers.set(no, setTimeout(() => { timers.delete(no); pushInquiry(no).catch((e) => odooLog(`${no}: ${e.message}`, true)); }, 1500));
}
let leadTimer: ReturnType<typeof setTimeout> | null = null;
export function scheduleLeads() {
  if (!odooEnabled() || leadTimer) return;
  leadTimer = setTimeout(() => { leadTimer = null; pushLeads().catch(() => 0); }, 1500);
}

/** Webhook aus Odoo (Automatisierungsregel „Webhook senden“): betroffenen Auftrag sofort abrufen */
export async function handleWebhook(body: any) {
  const model = String(body?._model ?? body?.model ?? '');
  const id = Number(body?._id ?? body?.id ?? 0);
  const find = (pred: (i: Inquiry) => boolean) => listInquiries().find(pred);
  let i: Inquiry | undefined;
  if (model === 'sale.order' && id) i = find((x) => x.odoo?.orderId === id);
  if (model === 'account.move' && id) {
    i = find((x) => !!x.odoo?.invoices?.some((v) => v.id === id));
    if (!i) {
      const [m] = await read<any>('account.move', [id], ['invoice_origin']).catch(() => []);
      const origins = String(m?.invoice_origin ?? '').split(',').map((s) => s.trim());
      i = find((x) => !!x.odoo?.orderName && origins.includes(x.odoo.orderName));
    }
  }
  if (i) { await pullInquiry(i.no); return `Anfrage ${i.no} aktualisiert`; }
  return syncAll();
}

export const odooOrderUrl = (id: number) => backendUrl('sale.order', id);
export const odooMoveUrl = (id: number) => backendUrl('account.move', id);
export { odooEnabled };
