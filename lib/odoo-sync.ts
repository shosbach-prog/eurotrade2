import 'server-only';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STATUS, DATA, UPLOADS, addHistory, draftOffer, fileCustomers, getInquiry, listAccessRequests, listInquiries, readJSON, saveAccessRequests, saveInquiry, saveCustomers, writeJSON, type AccessRequest, type InqLine, type Inquiry, type OdooInvoice, type Status } from './store';
import { OdooError, action, backendUrl, create, odooCall, odooConfig, odooEnabled, read, redact, searchRead, write } from './odoo';
import { adminProduct } from './catalog';
import { decoLabel, teamLabel } from './deco';
import { DRUCK, printFileFor } from './druck';

/**
 * Abgleich Shop ⇄ Odoo 19
 *   Shop → Odoo: Bestellungen als Verkaufsauftrag im ENTWURF (inkl. Kunde, Lieferadresse, Positionen, Veredelung, Logos/Druckdateien),
 *                Textil-Varianten werden erst bei der ersten Bestellung angelegt, Website-Anfragen als CRM-Leads
 *   Odoo → Shop: Auftrags-/Lieferstatus, Rechnungen + Zahlstatus (Odoo ist führend für Rechnungen)
 *
 * Grundsätze: Vorhandene Odoo-Artikel werden nie verändert · keine doppelten Artikel, Kunden oder Aufträge ·
 * ein in Odoo bearbeiteter oder bestätigter Auftrag wird vom Shop nicht mehr überschrieben.
 */

/* ---------- Zustand / Protokoll ---------- */
type VariantRef = { id: number; own: boolean; ek?: number | null; supplierinfo?: number | null };
type OdooState = {
  since?: string; lastSync?: string | null; lastResult?: string | null; log: { date: string; text: string; error?: boolean }[];
  products?: Record<string, number>; variants?: Record<string, VariantRef>; supplierId?: number | null; categoryId?: number | null;
};
const STATE = path.join(DATA, 'odoo.json');
export const odooState = (): OdooState => readJSON<OdooState>(STATE, { log: [] });
function saveState(patch: Partial<OdooState>) { writeJSON(STATE, { ...odooState(), ...patch }); }
export function odooLog(text: string, error = false) {
  const s = odooState();
  text = redact(text);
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
const cache = new Map<string, number>();
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Pro Anfrage nur ein Odoo-Vorgang gleichzeitig (verhindert doppelte Aufträge bei schnellen Folgeaufrufen) */
const locks = new Map<string, Promise<unknown>>();
function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(key, next);
  next.finally(() => { if (locks.get(key) === next) locks.delete(key); }).catch(() => {});
  return next;
}

async function countryId(code = 'DE') {
  const k = `country:${code}`;
  if (cache.has(k)) return cache.get(k)!;
  const r = await searchRead<{ id: number }>('res.country', [['code', '=', code]], ['id'], { limit: 1 });
  if (r[0]) cache.set(k, r[0].id);
  return r[0]?.id ?? null;
}
/** „44263 Dortmund“ → PLZ + Ort */
function splitCity(city = '') { const m = /^\s*(?:D-)?(\d{4,5})\s+(.+)$/.exec(city); return m ? { zip: m[1], city: m[2].trim() } : { zip: '', city: city.trim() }; }
const normAddr = (s: unknown) => String(s || '').toLowerCase().replace(/str(\.|asse|aße)\b/g, 'str').replace(/[^a-z0-9äöü]/g, '');

/* ======================================================================
   Kunden + Lieferadressen → res.partner (ohne Dubletten, ohne Überschreiben)
   ====================================================================== */
type PartnerIn = { name: string; company?: string; email?: string; phone?: string; street?: string; city?: string; ref?: string; vat?: string };
type PartnerRow = { id: number; name: string; parent_id: [number, string] | false; ref: string | false; email: string | false; phone: string | false; street: string | false; zip: string | false; city: string | false; is_company: boolean };
const PFIELDS = ['id', 'name', 'parent_id', 'ref', 'email', 'phone', 'street', 'zip', 'city', 'is_company'];

/** Vorhandenen Kontakt finden: Kundennummer (ref) → E-Mail → Firma. Gibt den Ansprechpartner zurück (Rechnung geht in Odoo an die Firma). */
export async function upsertPartner(c: PartnerIn): Promise<number> {
  const email = (c.email ?? '').trim().toLowerCase();
  const addr = splitCity(c.city);
  const address: Record<string, unknown> = {};
  if (c.street) address.street = c.street.trim();
  if (addr.zip) address.zip = addr.zip;
  if (addr.city) address.city = addr.city;
  if (c.street || addr.city) { const cid = await countryId('DE'); if (cid) address.country_id = cid; }

  let found: PartnerRow[] = [];
  if (c.ref) found = await searchRead('res.partner', [['ref', '=', c.ref]], PFIELDS, { limit: 1, order: 'id asc' });
  if (!found.length && email) found = await searchRead('res.partner', [['email', '=ilike', email]], PFIELDS, { limit: 1, order: 'id asc' });
  if (found.length) {
    // Bestehende Stammdaten nicht überschreiben – nur leere Felder ergänzen
    const p = found[0];
    const fill: Record<string, unknown> = {};
    if (c.ref && !p.ref) fill.ref = c.ref;
    if (c.phone && !p.phone) fill.phone = c.phone;
    if (!p.street && !p.city && !p.parent_id) Object.assign(fill, address);
    if (Object.keys(fill).length) await write('res.partner', [p.id], fill);
    return p.id;
  }
  if (c.company?.trim()) {
    const co = await searchRead<PartnerRow>('res.partner', [['is_company', '=', true], ['name', '=ilike', c.company.trim()]], PFIELDS, { limit: 1, order: 'id asc' });
    const companyId = co[0]?.id ?? await create('res.partner', { name: c.company.trim(), is_company: true, customer_rank: 1, ...address, ...(c.vat ? { vat: c.vat } : {}) });
    if (!c.name?.trim() || c.name.trim().toLowerCase() === c.company.trim().toLowerCase()) {
      if (!co[0] && email) await write('res.partner', [companyId], { email, ...(c.ref ? { ref: c.ref } : {}) });
      return companyId;
    }
    // Ansprechpartner unter der Firma (gleicher Name → wiederverwenden)
    const person = await searchRead<{ id: number }>('res.partner', [['parent_id', '=', companyId], ['name', '=ilike', c.name.trim()]], ['id'], { limit: 1 });
    if (person[0]) { if (email) await write('res.partner', [person[0].id], { email }).catch(() => {}); return person[0].id; }
    return create('res.partner', { name: c.name.trim(), parent_id: companyId, type: 'contact', email: email || false, customer_rank: 1, ...(c.ref ? { ref: c.ref } : {}), ...(c.phone ? { phone: c.phone } : {}) });
  }
  return create('res.partner', { name: (c.name || email || 'Shop-Kunde').trim(), email: email || false, customer_rank: 1, ...(c.ref ? { ref: c.ref } : {}), ...(c.phone ? { phone: c.phone } : {}), ...address });
}

/** Lieferadresse: gleiche Adresse wie Kunde/Firma → Kunde selbst, sonst vorhandene oder neue Lieferadresse unter der Firma */
async function shippingPartner(partnerId: number, c: { name?: string; company?: string; street?: string; city?: string }) {
  if (!c.street?.trim() && !c.city?.trim()) return partnerId;
  const a = splitCity(c.city);
  const [p] = await read<PartnerRow>('res.partner', [partnerId], PFIELDS);
  const parentId = p?.parent_id ? p.parent_id[0] : null;
  const [parent] = parentId ? await read<PartnerRow>('res.partner', [parentId], PFIELDS) : [];
  const same = (x?: PartnerRow) => !!x && normAddr(x.street) === normAddr(c.street) && (!a.zip || normAddr(x.zip) === normAddr(a.zip)) && normAddr(x.city) === normAddr(a.city);
  if (same(p)) return partnerId;
  if (same(parent)) return parentId!;
  const root = parentId ?? partnerId;
  const kids = await searchRead<PartnerRow>('res.partner', [['parent_id', '=', root], ['type', '=', 'delivery']], PFIELDS);
  const hit = kids.find((k) => same(k));
  if (hit) return hit.id;
  const cid = await countryId('DE');
  return create('res.partner', { parent_id: root, type: 'delivery', name: (c.name || c.company || 'Lieferadresse').trim(), street: c.street?.trim() || false, zip: a.zip || false, city: a.city || false, ...(cid ? { country_id: cid } : {}) });
}

/* ======================================================================
   Artikel: Textil-Varianten erst bei der ersten Bestellung anlegen
   ====================================================================== */
const normKey = (s: string) => s.toUpperCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'SS').replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
/** Eindeutige Lieferanten-Artikelnummer der Variante: aus dem L-Shop-Feed, sonst Art.-Nr.-FARBE-GRÖSSE */
export function variantKey(sku: string, color: string, size: string, id?: string) {
  const p = id ? adminProduct(id).p : null;
  const k = `${color}|${size}`;
  const fromFeed = p?.skuBy?.[k];
  return { key: fromFeed ? fromFeed.trim() : [normKey(sku), color && normKey(color), size && normKey(size)].filter(Boolean).join('-'), ean: p?.eanBy?.[k] ?? null, fromFeed: !!fromFeed };
}

const SUPPLIER = () => (process.env.ODOO_SUPPLIER ?? 'L-SHOP-TEAM').trim();
async function supplierId() {
  const known = odooState().supplierId;
  if (known) return known;
  const name = SUPPLIER();
  let r = await searchRead<{ id: number }>('res.partner', [['name', 'ilike', name], ['supplier_rank', '>', 0]], ['id'], { limit: 1, order: 'id asc' });
  if (!r.length) r = await searchRead<{ id: number }>('res.partner', [['name', '=ilike', name]], ['id'], { limit: 1, order: 'id asc' });
  const id = r[0]?.id ?? await create('res.partner', { name, is_company: true, supplier_rank: 1 });
  if (!r.length) odooLog(`Lieferant „${name}“ in Odoo angelegt`);
  saveState({ supplierId: id });
  return id;
}
async function categoryId() {
  const known = odooState().categoryId;
  if (known) return known;
  const name = (process.env.ODOO_PRODUCT_CATEGORY ?? 'Shop-Textilien (automatisch)').trim();
  const r = await searchRead<{ id: number }>('product.category', [['name', '=', name]], ['id'], { limit: 1 });
  const id = r[0]?.id ?? await create('product.category', { name });
  saveState({ categoryId: id });
  return id;
}

/** Aktueller Einkaufspreis (Staffel nach Gesamtmenge je Artikel + Größenaufpreis) */
function currentEk(id: string | undefined, size: string, totalQty: number): number | null {
  const p = id ? adminProduct(id).p : null;
  if (!p) return null;
  const t = [...(p.baseTiers ?? [])].filter((x) => x.price > 0).sort((a, b) => b.min - a.min).find((x) => totalQty >= x.min);
  const base = t?.price ?? p.basePrice;
  return base == null ? null : round2(base + (p.sizeExtra?.[size] ?? 0));
}

/**
 * Variante in Odoo finden – nie verändern:
 *   1. Lieferanten-Preisliste (product.supplierinfo) mit Lieferanten-Artikelnummer
 *   2. Interne Referenz (default_code) oder EAN (barcode)
 *   3. Großhandelsartikel mit Varianten: Vorlage mit Art.-Nr. + Attributwerte Farbe und Größe
 * Sonst neu anlegen (eigene Kategorie, Lieferant L-SHOP, aktueller EK).
 */
async function variantProduct(l: InqLine, totalQty: number): Promise<{ id: number; created: boolean }> {
  const { key, ean } = variantKey(l.sku, l.color, l.size, l.id);
  const st = odooState();
  const known = st.variants?.[key];
  if (known) {
    const ok = await read<{ id: number; active: boolean }>('product.product', [known.id], ['id', 'active']).then((r) => r.length > 0).catch(() => false);
    if (ok) { if (known.own) await refreshOwnPrice(key, known, l, totalQty); return { id: known.id, created: false }; }
  }
  const remember = (ref: VariantRef) => { const s = odooState(); saveState({ variants: { ...(s.variants ?? {}), [key]: ref } }); };

  const si = await searchRead<{ product_id: [number, string] | false; product_tmpl_id: [number, string] | false }>('product.supplierinfo', [['product_code', '=', key]], ['product_id', 'product_tmpl_id'], { limit: 5 });
  for (const s of si) {
    if (s.product_id) { remember({ id: s.product_id[0], own: false }); return { id: s.product_id[0], created: false }; }
    if (s.product_tmpl_id) {
      const v = await searchRead<{ id: number }>('product.product', [['product_tmpl_id', '=', s.product_tmpl_id[0]]], ['id'], { limit: 2 });
      if (v.length === 1) { remember({ id: v[0].id, own: false }); return { id: v[0].id, created: false }; }
    }
  }
  const byCode = await searchRead<{ id: number }>('product.product', ean ? ['|', ['default_code', '=', key], ['barcode', '=', ean]] : [['default_code', '=', key]], ['id'], { limit: 1 });
  if (byCode[0]) { remember({ id: byCode[0].id, own: false }); return { id: byCode[0].id, created: false }; }
  if (l.color && l.size) {
    const byAttr = await searchRead<{ id: number }>('product.product', [['product_tmpl_id.default_code', '=', l.sku], ['product_template_attribute_value_ids.name', '=ilike', l.color], ['product_template_attribute_value_ids.name', '=ilike', l.size]], ['id'], { limit: 2 }).catch(() => []);
    if (byAttr.length === 1) { remember({ id: byAttr[0].id, own: false }); return { id: byAttr[0].id, created: false }; }
  }

  // neu anlegen – erst jetzt, bei der ersten Bestellung dieser Variante
  const ek = currentEk(l.id, l.size, totalQty);
  const p = l.id ? adminProduct(l.id).p : null;
  const tmpl = await create('product.template', {
    name: [`${l.sku} ${l.name}`, l.color, l.size].filter(Boolean).join(' – '),
    default_code: key, ...(ean ? { barcode: ean } : {}),
    type: 'consu', sale_ok: true, purchase_ok: true, categ_id: await categoryId(),
    list_price: l.price ?? 0, ...(ek != null ? { standard_price: ek } : {}),
    description_purchase: [`Lieferant: ${SUPPLIER()}`, `Art.-Nr. ${l.sku}`, l.color && `Farbe ${l.color}`, l.size && `Größe ${l.size}`, p?.brand].filter(Boolean).join(' · '),
  });
  const v = await searchRead<{ id: number }>('product.product', [['product_tmpl_id', '=', tmpl]], ['id'], { limit: 1 });
  if (!v[0]) throw new OdooError(`Variante ${key} konnte nicht angelegt werden.`);
  const supplierinfo = await create('product.supplierinfo', { partner_id: await supplierId(), product_tmpl_id: tmpl, product_id: v[0].id, product_code: key, product_name: `${l.sku} ${l.name}`, ...(ek != null ? { price: ek } : {}), min_qty: 1 });
  remember({ id: v[0].id, own: true, ek, supplierinfo });
  odooLog(`Artikel ${key} in Odoo angelegt`);
  return { id: v[0].id, created: true };
}
/** Nur bei selbst angelegten Shop-Artikeln: Einkaufspreis aktuell halten (Großhandelsartikel bleiben unberührt) */
async function refreshOwnPrice(key: string, ref: VariantRef, l: InqLine, totalQty: number) {
  const ek = currentEk(l.id, l.size, totalQty);
  if (ek == null || ek === ref.ek) return;
  await write('product.product', [ref.id], { standard_price: ek }).catch(() => {});
  if (ref.supplierinfo) await write('product.supplierinfo', [ref.supplierinfo], { price: ek }).catch(() => {});
  const s = odooState(); saveState({ variants: { ...(s.variants ?? {}), [key]: { ...ref, ek } } });
}

/* ---------- Platzhalter für Nicht-Textil-Positionen (Veredelung, Versand, Rabatt) ---------- */
const PRODUCTS = {
  deko: { code: 'ET-VEREDELUNG', name: 'Veredelung (Druck/Stick)', type: 'service' },
  versand: { code: 'ET-VERSAND', name: 'Versand', type: 'service' },
  rabatt: { code: 'ET-RABATT', name: 'Rabatt', type: 'service' },
  sonstiges: { code: 'ET-SONSTIGES', name: 'Sonstige Position (Shop)', type: 'service' },
} as const;
type Kind = keyof typeof PRODUCTS;
async function serviceProduct(kind: Kind) {
  const def = PRODUCTS[kind];
  const known = odooState().products?.[def.code];
  if (known) return known;
  const r = await searchRead<{ id: number }>('product.product', [['default_code', '=', def.code]], ['id'], { limit: 1 });
  let id = r[0]?.id;
  if (!id) {
    const tmpl = await create('product.template', { name: def.name, default_code: def.code, type: def.type, sale_ok: true, purchase_ok: false, list_price: 0, categ_id: await categoryId() });
    id = (await searchRead<{ id: number }>('product.product', [['product_tmpl_id', '=', tmpl]], ['id'], { limit: 1 }))[0]?.id;
    odooLog(`Produkt „${def.name}“ (${def.code}) in Odoo angelegt`);
  }
  if (!id) throw new OdooError(`Produkt ${def.code} konnte nicht angelegt werden.`);
  saveState({ products: { ...(odooState().products ?? {}), [def.code]: id } });
  return id;
}
function lineKind(text: string): Kind {
  if (/^(Veredelung|Personalisierung|Mindermengen|Einricht|Digitalisier|Sieb|Film|Stick-?Programm)/i.test(text)) return 'deko';
  if (/rabatt/i.test(text)) return 'rabatt';
  if (/^versand/i.test(text)) return 'versand';
  return 'sonstiges';
}

/* ======================================================================
   Bestellung → sale.order (Entwurf)
   ====================================================================== */
const PUSH_FROM = (process.env.ODOO_PUSH_FROM ?? 'angenommen').trim();
const pushStatuses: Status[] = PUSH_FROM === 'neu' ? ['neu', 'angebot', 'angenommen', 'bestellt', 'geliefert'] : PUSH_FROM === 'angebot' ? ['angebot', 'angenommen', 'bestellt', 'geliefert'] : ['angenommen', 'bestellt', 'geliefert'];
const AUTO_CONFIRM = (process.env.ODOO_AUTO_CONFIRM ?? 'false').toLowerCase() === 'true';
const fmtDate = (d: Date) => d.toISOString().slice(0, 10);

/** Veredelungsangaben einer Textilposition für die Auftragszeile */
function decoInfo(l: InqLine) {
  const d = l.deco;
  if (!d) return '';
  return [
    `Veredelung: ${decoLabel(d)}`,
    d.place && Object.keys(d.place).length ? `Lage: ${Object.entries(d.place).map(([p, v]) => `${p} ${Math.round(v.w)} % Breite`).join(', ')}` : '',
    d.note ? `Hinweis Kunde: ${d.note}` : '',
    d.team?.rows.length ? `Personalisierung (${d.team.pos}): ${teamLabel(d.team.rows)}` : '',
    l.incl ? 'Veredelung im Preis enthalten' : '',
  ].filter(Boolean).join('\n');
}

type OrderLine = { kind: 'textil' | Kind; text: string; qty: number; price: number; inq?: InqLine };
/** Positionen: Angebot (oder Entwurf daraus) – Textilzeilen werden der angefragten Variante zugeordnet */
function orderLines(i: Inquiry): OrderLine[] {
  const o = i.offer ?? draftOffer(i);
  const used = new Set<number>();
  const out: OrderLine[] = [];
  for (const l of o.lines.filter((x) => x.qty > 0 || x.price !== 0)) {
    const k = i.lines.findIndex((x, n) => !used.has(n) && l.text.includes(x.sku) && (!x.color || (l.detail ?? '').includes(x.color)) && (!x.size || (l.detail ?? '').split(',').map((s) => s.trim()).includes(x.size)));
    const inq = k >= 0 ? i.lines[k] : undefined;
    if (k >= 0) used.add(k);
    out.push({ kind: inq ? 'textil' : lineKind(l.text), text: [l.text, l.detail, inq ? decoInfo(inq) : ''].filter(Boolean).join('\n'), qty: l.qty || 1, price: l.price, inq });
  }
  if (o.shipping > 0) out.push({ kind: 'versand', text: 'Versand', qty: 1, price: o.shipping });
  return out;
}

/** Verfügbarkeit + Einkaufspreise prüfen (aktueller Stand L-Shop-Katalog) → interne Hinweise */
function checks(i: Inquiry) {
  const warn: string[] = [];
  const qtyBy = i.lines.reduce<Record<string, number>>((m, l) => ({ ...m, [l.id ?? l.sku]: (m[l.id ?? l.sku] ?? 0) + l.qty }), {});
  for (const l of i.lines) {
    const p = l.id ? adminProduct(l.id).p : null;
    const what = `${l.sku} ${l.color} ${l.size}`.trim();
    if (!p || p.hidden) { warn.push(`${what}: nicht mehr im Sortiment`); continue; }
    const stock = p.stockBy?.[`${l.color}|${l.size}`];
    if (stock != null && stock < l.qty) warn.push(`${what}: nur ${stock} verfügbar, bestellt ${l.qty}`);
    const ec = p.eol?.colors[l.color];
    if (p.eol?.all || (ec && (!ec.sizes || ec.sizes.includes(l.size)))) warn.push(`${what}: Auslaufartikel${(ec?.date ?? p.eol?.date) ? ` bis ${ec?.date ?? p.eol?.date}` : ''}`);
    const ek = currentEk(l.id, l.size, qtyBy[l.id ?? l.sku]);
    if (ek != null && l.ek != null && Math.abs(ek - l.ek) > 0.005) warn.push(`${what}: EK geändert ${l.ek.toFixed(2)} → ${ek.toFixed(2)} €`);
  }
  return warn;
}

/** Dateien zum Auftrag: Kundenlogos, Motiv-Vorschauen, Korrekturabzüge, Druckdateien */
function orderFiles(i: Inquiry) {
  const files = new Map<string, { name: string; file: string }>();
  const upload = (id: string, fallback: string) => {
    if (!/^[a-f0-9]{24}$/.test(id)) return;
    const meta = readJSON<{ name: string; ext: string } | null>(path.join(UPLOADS, `${id}.json`), null);
    const file = meta && path.join(UPLOADS, `${id}.${meta.ext}`);
    if (meta && file && fs.existsSync(file)) files.set(`upload:${id}`, { name: meta.name || `${fallback}.${meta.ext}`, file });
  };
  for (const l of i.lines) {
    const d = l.deco;
    if (d?.logoId) upload(d.logoId, 'Logo');
    for (const [pos, lg] of Object.entries(d?.logos ?? {})) upload(lg.id, `Logo ${pos}`);
    (d?.previews ?? []).forEach((id, n) => upload(id, `Vorschau ${l.color}${n ? ' hinten' : ''}`));
    const pf = printFileFor(l.sku);
    if (pf && fs.existsSync(path.join(DRUCK, pf))) files.set(`druck:${l.sku}`, { name: `Druckdatei ${l.sku} – ${path.basename(pf)}`, file: path.join(DRUCK, pf) });
  }
  for (const f of i.proof?.ids ?? []) upload(f.id, `Korrekturabzug ${f.name}`);
  return files;
}
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf', ai: 'application/postscript', eps: 'application/postscript' };
async function attachFiles(orderId: number, i: Inquiry, done: Record<string, number>) {
  let n = 0;
  for (const [key, f] of orderFiles(i)) {
    if (done[key]) continue;
    const tag = `shop:${i.no}:${key}`;
    const existing = await searchRead<{ id: number }>('ir.attachment', [['res_model', '=', 'sale.order'], ['res_id', '=', orderId], ['description', '=', tag]], ['id'], { limit: 1 });
    if (existing[0]) { done[key] = existing[0].id; continue; }
    const size = fs.statSync(f.file).size;
    if (size > 40 * 1024 * 1024) { odooLog(`${i.no}: ${f.name} zu groß für Odoo (${Math.round(size / 1048576)} MB)`, true); continue; }
    const ext = path.extname(f.file).slice(1).toLowerCase();
    done[key] = await create('ir.attachment', { name: f.name, datas: fs.readFileSync(f.file).toString('base64'), res_model: 'sale.order', res_id: orderId, description: tag, ...(MIME[ext] ? { mimetype: MIME[ext] } : {}) });
    n++;
  }
  return n;
}

/** Bestellung nach Odoo übertragen – idempotent, je Anfrage nur ein Vorgang gleichzeitig */
export function pushInquiry(no: string, opts: { force?: boolean } = {}) {
  return locked(`push:${no}`, () => doPush(no, opts));
}
async function doPush(no: string, opts: { force?: boolean }) {
  const i = getInquiry(no);
  if (!i || !odooEnabled()) return null;
  since();
  if (!i.odoo?.orderId && (!pushStatuses.includes(i.status ?? 'neu') || i.status === 'abgelehnt')) return i.odoo ?? null;
  const lines = orderLines(i);
  const warn = checks(i);
  const hash = sha({ lines: lines.map(({ inq, ...l }) => l), status: i.status, c: i.customer, warn, files: [...orderFiles(i).keys()] });
  if (!opts.force && i.odoo?.hash === hash && !i.odoo?.error) return i.odoo;
  const link = { ...(i.odoo ?? {}) } as NonNullable<Inquiry['odoo']>;
  const notes: string[] = [];
  try {
    const c = i.customer;
    link.partnerId = await upsertPartner({ name: c.name, company: c.company, email: c.email, phone: c.phone, street: c.street, city: c.city, ref: i.zugangscode ?? undefined });
    const shipId = await shippingPartner(link.partnerId, c);

    // Auftrag nur einmal: gespeicherte ID → Kundenreferenz = Anfrage-Nr. (auch nach Datenverlust im Shop)
    type O = { id: number; name: string; state: string; write_date: string };
    let order = link.orderId ? (await read<O>('sale.order', [link.orderId], ['id', 'name', 'state', 'write_date']))[0] : undefined;
    if (!order) order = (await searchRead<O>('sale.order', [['client_order_ref', '=', i.no]], ['id', 'name', 'state', 'write_date'], { limit: 1, order: 'id asc' }))[0];

    const editedInOdoo = !!order && !!link.writeDate && order.write_date !== link.writeDate;
    const editable = !!order && ['draft', 'sent'].includes(order.state) && !editedInOdoo;
    if (!order || editable) {
      const totals = i.lines.reduce<Record<string, number>>((m, l) => ({ ...m, [l.id ?? l.sku]: (m[l.id ?? l.sku] ?? 0) + l.qty }), {});
      const vals: unknown[] = [];
      let created = 0;
      for (const l of lines) {
        let pid: number;
        if (l.kind === 'textil' && l.inq) { const v = await variantProduct(l.inq, totals[l.inq.id ?? l.inq.sku]); pid = v.id; if (v.created) created++; }
        else pid = await serviceProduct(l.kind === 'textil' ? 'sonstiges' : l.kind);
        vals.push([0, 0, { product_id: pid, name: l.text, product_uom_qty: l.qty, price_unit: l.price }]);
      }
      const o = i.offer;
      const head: Record<string, unknown> = { partner_id: link.partnerId, partner_shipping_id: shipId, client_order_ref: i.no, origin: `Shop ${i.no}` };
      if (o?.note) head.note = html(o.note);
      if (o?.sentAt) head.validity_date = fmtDate(new Date(new Date(o.sentAt).getTime() + o.validDays * 864e5));
      if (!order) {
        const id = await create('sale.order', { ...head, order_line: vals });
        order = (await read<O>('sale.order', [id], ['id', 'name', 'state', 'write_date']))[0];
        addHistory(i, `In Odoo als Entwurf ${order.name} angelegt${created ? ` (${created} neue Artikel)` : ''}`);
        odooLog(`${i.no} → Odoo ${order.name} (Entwurf)${created ? `, ${created} Artikel neu` : ''}`);
      } else {
        await write('sale.order', [order.id], { ...head, order_line: [[5, 0, 0], ...vals] });
        odooLog(`${i.no} → Odoo ${order.name} aktualisiert`);
      }
    } else if (link.hash && link.hash !== hash) {
      notes.push(editedInOdoo ? `Entwurf ${order.name} wurde in Odoo bearbeitet – Änderungen aus dem Shop bitte dort nachtragen` : `Odoo-Auftrag ${order.name} ist bestätigt – Änderungen bitte direkt in Odoo`);
    }

    // Dateien + interne Hinweise (Verfügbarkeit, EK) am Auftrag
    const files = { ...(link.files ?? {}) };
    const added = await attachFiles(order.id, i, files);
    link.files = files;
    const wh = sha(warn);
    if (warn.length && link.warnHash !== wh) {
      await odooCall('sale.order', 'message_post', { ids: [order.id], body: `Shop-Prüfung ${i.no}: ${warn.join(' · ')}`, message_type: 'comment', subtype_xmlid: 'mail.mt_note' }).catch((e) => odooLog(`${i.no} Notiz: ${e.message}`, true));
      notes.push(`Hinweise an Odoo-Auftrag: ${warn.join(' · ')}`);
    }
    link.warnHash = wh;
    if (added) notes.push(`${added} Datei(en) an Odoo-Auftrag ${order.name} angehängt`);

    // Bestätigen nur, wenn ausdrücklich gewünscht – Standard: Entwurf, Bestätigung in Odoo
    const st = i.status ?? 'neu';
    if (AUTO_CONFIRM && ['angenommen', 'bestellt', 'geliefert'].includes(st) && ['draft', 'sent'].includes(order.state)) {
      await action('sale.order', [order.id], 'action_confirm'); notes.push(`Odoo-Auftrag ${order.name} bestätigt`); order.state = 'sale';
    }
    if (st === 'abgelehnt' && ['draft', 'sent'].includes(order.state) && !editedInOdoo) {
      await action('sale.order', [order.id], 'action_cancel', { disable_cancel_warning: true }).catch((e) => odooLog(`${order!.name} stornieren: ${e.message}`, true));
      order.state = 'cancel';
    }
    const [after] = await read<O>('sale.order', [order.id], ['write_date', 'state']);
    Object.assign(link, { orderId: order.id, orderName: order.name, state: after?.state ?? order.state, writeDate: after?.write_date ?? null, hash, syncedAt: new Date().toISOString(), error: null });
  } catch (e: any) {
    link.error = redact(e?.message ?? String(e));
    link.syncedAt = new Date().toISOString();
    odooLog(`${i.no}: ${link.error}`, true);
  }
  // frisch lesen (Kunde/Admin können parallel gespeichert haben), nur Odoo-Teil + Verlauf ergänzen
  const fresh = getInquiry(no) ?? i;
  const seen = new Set((fresh.history ?? []).map((h) => `${h.date}|${h.text}`));
  fresh.history = [...(fresh.history ?? []), ...(i.history ?? []).filter((h) => !seen.has(`${h.date}|${h.text}`))];
  for (const t of notes) addHistory(fresh, t);
  fresh.odoo = link;
  saveInquiry(fresh, { fromOdoo: true });
  return link;
}

/* ======================================================================
   Odoo → Shop: Status, Lieferung, Rechnungen
   ====================================================================== */
const ODOO_STATE: Record<string, string> = { draft: 'Entwurf', sent: 'Angebot gesendet', sale: 'Auftrag', done: 'Gesperrt', cancel: 'Storniert' };
export const odooStateLabel = (s?: string | null) => (s ? ODOO_STATE[s] ?? s : '–');

export function pullInquiry(no: string) { return locked(`push:${no}`, () => doPull(no)); }
async function doPull(no: string) {
  const i = getInquiry(no);
  if (!i?.odoo?.orderId || !odooEnabled()) return null;
  const link = i.odoo;
  try {
    const [o] = await read<any>('sale.order', [link.orderId!], ['name', 'state', 'invoice_ids', 'amount_total', 'invoice_status', 'write_date']);
    if (!o) { link.error = 'Auftrag in Odoo nicht mehr vorhanden'; link.orderId = null; saveInquiry(i, { fromOdoo: true }); return link; }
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
    const st = i.status ?? 'neu';
    let next: Status | null = null;
    if (o.state === 'sale' && link.state !== 'sale' && st === 'angenommen') next = 'bestellt';
    if (o.state === 'sale' && ['neu', 'angebot'].includes(st)) next = 'angenommen';
    if (o.state === 'cancel' && st !== 'abgelehnt' && st !== 'geliefert') next = 'abgelehnt';
    if (delivery === 'full' && ['angenommen', 'bestellt'].includes(st)) next = 'geliefert';
    if (o.state === 'sale' && link.state !== 'sale') addHistory(i, `Odoo-Auftrag ${o.name} bestätigt`);
    if (next) {
      i.status = next; addHistory(i, `Status aus Odoo: ${STATUS[next]}`);
      if (next === 'angenommen') i.acceptedAt ??= new Date().toISOString();
      if (next === 'geliefert') i.deliveredAt ??= new Date().toISOString();
    }
    // writeDate nur nachziehen, wenn wir selbst zuletzt geschrieben haben – sonst bleibt „in Odoo bearbeitet“ erkennbar
    Object.assign(link, { orderName: o.name, state: o.state, delivery: delivery ?? null, invoiceStatus: o.invoice_status ?? null, invoices, pulledAt: new Date().toISOString(), error: null });
    link.hash = sha({ lines: orderLines(i).map(({ inq, ...l }) => l), status: i.status, c: i.customer, warn: checks(i), files: [...orderFiles(i).keys()] });
  } catch (e: any) {
    link.error = redact(e?.message ?? String(e));
    odooLog(`${i.no} abrufen: ${link.error}`, true);
  }
  i.odoo = link;
  saveInquiry(i, { fromOdoo: true });
  return link;
}

/** Rechnung in Odoo aus dem bestätigten Auftrag erzeugen (Odoo führt die Rechnung) – optional als Abschlag in % */
export async function createOdooInvoice(no: string, pct?: number) {
  const first = await pushInquiry(no, { force: true });
  if (!first?.orderId) throw new OdooError(first?.error ?? 'Die Bestellung ist noch nicht in Odoo (erst ab Status „Angenommen“).');
  const [o] = await read<any>('sale.order', [first.orderId], ['state', 'invoice_ids', 'name']);
  if (o.state !== 'sale') throw new OdooError(`Auftrag ${o.name} ist noch ein Entwurf – bitte zuerst in Odoo prüfen und bestätigen.`);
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

/* ======================================================================
   Website-Anfragen → CRM, Kundenkonten → Kontakte
   ====================================================================== */
export async function pushLead(r: AccessRequest) {
  const kind = r.kind === 'preis' ? 'Preisanfrage' : 'Zugangsanfrage';
  const desc = [
    r.type && `Wir sind: ${r.type}`, r.category && `Kategorie: ${r.category}`, r.qty && `Menge: ${r.qty}`, r.deco && `Veredelung: ${r.deco}`,
    r.sample && 'Muster gewünscht', r.message && `\n${r.message}`,
  ].filter(Boolean).join('\n');
  const partnerId = await upsertPartner({ name: r.name, company: r.company, email: r.email, phone: r.phone }).catch(() => null);
  // gleiche Anfrage nicht doppelt (z. B. nach Neustart mitten im Übertragen)
  const tag = `Shop-Anfrage ${r.id}`;
  const dup = await searchRead<{ id: number }>('crm.lead', [['email_from', '=ilike', r.email], ['description', 'ilike', tag]], ['id'], { limit: 1, context: { active_test: false } }).catch(() => []);
  if (dup[0]) return dup[0].id;
  const id = await create('crm.lead', {
    name: `${kind}: ${r.company || r.name}${r.category ? ` – ${r.category}` : ''}`,
    type: (process.env.ODOO_LEAD_TYPE ?? 'opportunity') === 'lead' ? 'lead' : 'opportunity',
    contact_name: r.name, partner_name: r.company || false, email_from: r.email, phone: r.phone || false,
    description: html(`${desc}\n\n${tag}`), ...(partnerId ? { partner_id: partnerId } : {}),
  });
  // Logo der Preisanfrage anhängen
  if (r.logoId) {
    const meta = readJSON<{ name: string; ext: string } | null>(path.join(UPLOADS, `${r.logoId}.json`), null);
    const file = meta && path.join(UPLOADS, `${r.logoId}.${meta.ext}`);
    if (meta && file && fs.existsSync(file) && fs.statSync(file).size < 40 * 1024 * 1024) await create('ir.attachment', { name: meta.name, datas: fs.readFileSync(file).toString('base64'), res_model: 'crm.lead', res_id: id, ...(MIME[meta.ext] ? { mimetype: MIME[meta.ext] } : {}) }).catch(() => {});
  }
  return id;
}
export function pushLeads() { return locked('leads', doLeads); }
async function doLeads() {
  if (!odooEnabled()) return 0;
  const from = since();
  const list = listAccessRequests();
  let n = 0;
  for (const r of list) {
    if (r.odooLeadId || r.date < from || (r.odooTries ?? 0) >= 5) continue;
    try { r.odooLeadId = await pushLead(r); n++; odooLog(`Lead „${r.company || r.name}“ → Odoo CRM`); }
    catch (e: any) { r.odooTries = (r.odooTries ?? 0) + 1; odooLog(`Lead ${r.email}: ${e.message}`, true); }
  }
  if (n || list.some((r) => r.odooTries)) {
    // nur Odoo-Felder zurückschreiben (neue Anfragen, die inzwischen eingingen, bleiben erhalten)
    const ids = new Map(list.map((r) => [r.id, r]));
    saveAccessRequests(listAccessRequests().map((r) => { const x = ids.get(r.id); return x ? { ...r, odooLeadId: x.odooLeadId, odooTries: x.odooTries } : r; }), { fromOdoo: true });
  }
  return n;
}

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
    let pushed = 0, failed = 0;
    const customers = await pushCustomers().catch(() => 0);
    const cutoff = new Date(Date.now() - Number(process.env.ODOO_SYNC_DAYS ?? 120) * 864e5).toISOString();
    for (const i of listInquiries()) {
      if (i.date < cutoff && !i.odoo?.orderId) continue;
      const done = i.odoo?.state === 'cancel' || (i.status === 'geliefert' && (i.odoo?.invoices ?? []).length > 0 && (i.odoo?.invoices ?? []).every((x) => x.state !== 'posted' || ['paid', 'reversed'].includes(x.payment)));
      if (i.odoo?.orderId && done && !i.odoo.error) continue;
      const l = await pushInquiry(i.no).catch(() => null);
      if (l?.error) { failed++; continue; }
      if (l?.orderId) { pushed++; await pullInquiry(i.no); }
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
export const pushesFrom = () => pushStatuses;
export { odooEnabled };
