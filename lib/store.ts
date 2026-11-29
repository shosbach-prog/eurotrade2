import 'server-only';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA = path.join(process.cwd(), 'data');
export const UPLOADS = path.join(DATA, 'uploads');
const INQ = path.join(DATA, 'anfragen');

export function readJSON<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function writeJSON(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
export const randomId = (bytes = 12) => crypto.randomBytes(bytes).toString('hex');

/* ---------- Kunden (Zugangscodes) ---------- */
export type Customer = {
  code: string;
  name: string;
  /** Aufschlag in % – leer = Standard (MARKUP_PERCENT) */
  markup?: number | null;
  /** eigene Staffel "10:5,50:10" – leer = Standard, "-" = keine */
  tiers?: string | null;
  /** Artikelnummern der Kundenkollektion */
  skus?: string[];
  /** true = Kunde sieht NUR seine Kollektion */
  exclusive?: boolean;
  /** hinterlegtes Logo (Upload-ID) */
  logoId?: string | null;
  logoName?: string | null;
  note?: string;
  active?: boolean;
  /** Login mit E-Mail + Passwort (zusätzlich zum Code) */
  email?: string | null;
  /** scrypt-Hash "salt:hash" – verlässt nie den Server */
  pw?: string | null;
  /** Selbst registriert, wartet auf Freigabe im Admin */
  pending?: boolean;
  createdAt?: string;
  /** Odoo-Kontakt (res.partner) */
  odooPartnerId?: number | null;
  odooHash?: string | null;
};
const CUST = path.join(DATA, 'kunden.json');

/** Codes aus .env (ACCESS_CODES=CODE:Name,…) – zusätzlich zu den im Admin angelegten */
function envCustomers(): Customer[] {
  return (process.env.ACCESS_CODES ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const [code, ...rest] = x.split(':');
    return { code: code.trim().toUpperCase(), name: rest.join(':').trim() || code.trim().toUpperCase(), active: true };
  });
}
export function fileCustomers(): Customer[] { return readJSON<Customer[]>(CUST, []); }
export function saveCustomers(list: Customer[]) { writeJSON(CUST, list); }
export function allCustomers(): (Customer & { source: 'admin' | 'env' })[] {
  const file = fileCustomers().map((c) => ({ ...c, source: 'admin' as const }));
  const env = envCustomers().filter((e) => !file.some((f) => f.code === e.code)).map((c) => ({ ...c, source: 'env' as const }));
  return [...file, ...env];
}
export const normEmail = (e: unknown) => String(e ?? '').trim().toLowerCase();
/** auch gesperrte/wartende Konten (für Registrierung + Login-Hinweis) */
export const anyCustomerByEmail = (email: string) => { const e = normEmail(email); return e ? fileCustomers().find((c) => normEmail(c.email) === e) ?? null : null; };
export const findCustomerByEmail = (email: string) => { const e = normEmail(email); return e ? fileCustomers().find((c) => normEmail(c.email) === e && c.active !== false) ?? null : null; };
/** Kunde ohne Passwort-Hash (für Admin-Oberfläche) */
export const publicCustomer = <T extends Customer>({ pw, ...c }: T) => ({ ...c, hasPw: !!pw });
export function updateCustomer(code: string, patch: Partial<Customer>) {
  const list = fileCustomers();
  const i = list.findIndex((c) => c.code === code);
  if (i < 0) return false;
  list[i] = { ...list[i], ...patch };
  saveCustomers(list);
  return true;
}
export const findCustomer = (code: string) => allCustomers().find((c) => c.code === code.toUpperCase() && c.active !== false) ?? null;

/* ---------- Anfragen / Angebote ---------- */
import { posLabel, decoText, logoText, type Deco } from './deco';
import { DEFAULT_PRICING, calcDeco, cleanPricing, teamUnit } from './deco-pricing';
export type { Deco };
export type InqLine = { id?: string; sku: string; name: string; color: string; size: string; qty: number; price: number | null; sum: number; deco?: Deco | null; /** Musterteil – wird bei Folgeauftrag angerechnet */ sample?: boolean; /** Einkaufspreis netto zum Zeitpunkt der Anfrage (für die Marge) */ ek?: number | null; /** Festpreis inkl. Veredelung (Motiv-/Team-Shop) – keine eigene Veredelungsposition */ incl?: boolean; /** Druckdatei (signierter Link) für Motivartikel, z. B. Satire-Kollektion */ print?: string };
export type OfferLine = { text: string; detail?: string; qty: number; price: number };
export type Offer = { lines: OfferLine[]; shipping: number; note: string; validDays: number; createdAt: string; sentAt?: string | null; vat: number };
export type Status = 'neu' | 'angebot' | 'angenommen' | 'bestellt' | 'geliefert' | 'abgelehnt';
export const STATUS: Record<Status, string> = { neu: 'Neu', angebot: 'Angebot gesendet', angenommen: 'Angenommen', bestellt: 'In Produktion', geliefert: 'Geliefert', abgelehnt: 'Abgelehnt' };
export type Inquiry = {
  no: string; date: string; zugangscode: string | null;
  customer: Record<string, string>; lines: InqLine[]; total: number;
  status?: Status; token?: string; offer?: Offer | null;
  history?: { date: string; text: string }[];
  acceptedAt?: string | null;
  /** Willkommensrabatt aus dem Newsletter */
  discount?: { code: string; pct: number } | null;
  reviewRequestedAt?: string | null;
  /** Erinnerung zum Angebot gesendet */
  remindedAt?: string | null;
  /** Erinnerung kurz vor Ablauf des Angebots */
  expiryRemindedAt?: string | null;
  /** Status „geliefert“ gesetzt – Bewertungseinladung folgt automatisch nach ein paar Tagen */
  deliveredAt?: string | null;
  /** Mail „Ihr Auftrag ist in Produktion“ gesendet */
  productionMailAt?: string | null;
  /** Direktbestellung aus einem Einzelversand-Shop (Preis steht fest, Angebot automatisch) */
  direct?: boolean;
  /** Direktbestellung per Vorkasse (Überweisung) – mit dem Klick verbindlich, Zahlung offen bis Geldeingang */
  payBy?: 'vorkasse';
  /** Online-Zahlung */
  payment?: { method: 'paypal'; status: 'offen' | 'bezahlt'; amount: number; orderId?: string | null; captureId?: string | null; payer?: string | null; paidAt?: string | null } | null;
  reviewRemindedAt?: string | null;
  /** Kunde hat die Motiv-Vorschau mit der Annahme freigegeben */
  previewApprovedAt?: string | null;
  /** Druck-/Stickfreigabe: Korrekturabzug vom Admin, Freigabe durch den Kunden */
  proof?: { ids: { id: string; name: string }[]; note?: string; sentAt?: string | null; approvedAt?: string | null; approvedBy?: string | null; changes?: { date: string; text: string }[] } | null;
  /** Bestellung über einen Vereins-/Team-Shop */
  team?: string | null;
  /** Versand: Paketdienst, Sendungsnummer, Zeitpunkte */
  shipment?: { carrier: string; tracking: string; shippedAt: string; deliveredAt?: string | null; labelId?: string | null; lastCheck?: string | null; status?: string | null } | null;
  /** Verknüpfung mit Odoo (Auftrag, Rechnungen) – siehe lib/odoo-sync.ts */
  odoo?: {
    partnerId?: number | null; orderId?: number | null; orderName?: string | null;
    /** sale.order.state: draft | sent | sale | done | cancel */
    state?: string | null; delivery?: string | null; invoiceStatus?: string | null;
    invoices?: OdooInvoice[];
    hash?: string | null; syncedAt?: string | null; pulledAt?: string | null; error?: string | null;
    /** write_date des Auftrags nach unserer letzten Änderung – weicht er ab, wurde in Odoo bearbeitet */
    writeDate?: string | null;
    /** übertragene Dateien: Schlüssel → ir.attachment-ID */
    files?: Record<string, number>;
    warnHash?: string | null;
  } | null;
};
/** Rechnung/Gutschrift aus Odoo (account.move) */
export type OdooInvoice = { id: number; name: string; state: string; type: string; payment: string; total: number; residual: number; date: string | null; due: string | null; /** Kundenportal-Link (PDF) */ url: string | null };

export function listInquiries(): Inquiry[] {
  if (!fs.existsSync(INQ)) return [];
  return fs.readdirSync(INQ).filter((f) => f.endsWith('.json'))
    .map((f) => readJSON<Inquiry | null>(path.join(INQ, f), null)).filter(Boolean)
    .map((i) => ({ ...i!, status: i!.status ?? 'neu' }))
    .sort((a, b) => b.date.localeCompare(a.date));
}
export function getInquiry(no: string): Inquiry | null {
  if (!/^[A-Z0-9-]+$/.test(no)) return null;
  const i = readJSON<Inquiry | null>(path.join(INQ, `${no}.json`), null);
  return i ? { ...i, status: i.status ?? 'neu' } : null;
}
export function saveInquiry(i: Inquiry, opts: { fromOdoo?: boolean } = {}) {
  writeJSON(path.join(INQ, `${i.no}.json`), i);
  // Odoo: Änderung im Hintergrund übertragen (blockiert die Anfrage nicht)
  if (!opts.fromOdoo && process.env.ODOO_URL) import('./odoo-sync').then((m) => m.schedulePush(i.no)).catch(() => {});
}
export function inquiryByToken(token: string) {
  if (!/^[a-f0-9]{32,}$/.test(token)) return null;
  return listInquiries().find((i) => i.token === token) ?? null;
}
export function addHistory(i: Inquiry, text: string) { i.history = [...(i.history ?? []), { date: new Date().toISOString(), text }]; }

/** Summen eines Angebots */
export function offerTotals(o: Offer) {
  const net = o.lines.reduce((s, l) => s + l.qty * l.price, 0) + (o.shipping || 0);
  const vat = Math.round(net * o.vat) / 100;
  return { net: Math.round(net * 100) / 100, vat, gross: Math.round((net + vat) * 100) / 100 };
}

/** Angebot aus der Anfrage vorbelegen (Shoppreise + Veredelung als eigene Position) */
export function draftOffer(i: Inquiry): Offer {
  const lines: OfferLine[] = i.lines.map((l) => ({ text: `${l.sample ? 'MUSTER · ' : ''}${l.sku} ${l.name}`, detail: [l.color, l.size, l.sample ? 'Musterteil – wird bei Folgeauftrag angerechnet' : '', l.incl && l.deco ? `inkl. ${l.deco.method} ${l.deco.positions.join(', ')}${logoText(l.deco) ? ` – ${logoText(l.deco)}` : ''}` : ''].filter(Boolean).join(', '), qty: l.qty, price: l.price ?? 0 }));
  const decos = new Map<string, { d: Deco; qty: number }>();
  const teamRows: { what: string; pos: string; n: number; names: string }[] = [];
  for (const l of i.lines) if (l.deco?.team?.rows.length) teamRows.push({ what: l.deco.team.what, pos: l.deco.team.pos, n: l.deco.team.rows.length, names: l.deco.team.rows.map((r) => [r.name, r.nr && `#${r.nr}`].filter(Boolean).join(' ')).join(', ') });
  for (const l of i.lines) if (l.deco && !l.incl) {
    // gleiche Veredelung über Größen hinweg zusammenfassen (Teamliste und Vorschaubilder zählen nicht)
    const k = JSON.stringify({ ...l.deco, team: null, previews: null });
    const e = decos.get(k) ?? { d: l.deco, qty: 0 };
    e.qty += l.qty; decos.set(k, e);
  }
  // Veredelung nach Kalkulation (Admin → Veredelung); „Beratung gewünscht“ bleibt bei 0 zum Ausfüllen
  const raw = readJSON<unknown>(path.join(DATA, 'veredelung.json'), null);
  const pricing = raw ? cleanPricing(raw) : DEFAULT_PRICING;
  for (const { d, qty } of decos.values()) {
    const motiv = [logoText(d), decoText(d)].filter(Boolean).join(' · ');
    const calc = calcDeco(pricing, d.method, d.positions.map((pos) => ({ pos, cm: d.sizes?.[pos] ?? 10 })), qty);
    if (!calc) { lines.push({ text: `Veredelung: ${d.method}`, detail: [posLabel(d), motiv].filter(Boolean).join(' · '), qty, price: 0 }); continue; }
    for (const c of calc.lines) {
      lines.push({ text: `Veredelung ${calc.method}: ${c.pos}`, detail: [`ca. ${c.cm} cm (${c.size})${c.tooBig ? ' – größer als Tabelle, bitte prüfen' : ''}`, motiv].filter(Boolean).join(' · '), qty, price: c.unit });
      if (c.setup > 0) lines.push({ text: `${calc.method === 'Stick' ? pricing.stick.setupLabel : pricing.druck.setupLabel} einmalig: ${c.pos}`, detail: c.size, qty: 1, price: c.setup });
    }
    if (calc.minApplied > 0) lines.push({ text: 'Mindermengenzuschlag Veredelung', detail: `Mindestbetrag ${pricing.minOrder.toFixed(2).replace('.', ',')} €`, qty: 1, price: calc.minApplied });
  }
  for (const t of teamRows) lines.push({ text: `Personalisierung ${t.what === 'nummer' ? 'Nummer' : t.what === 'name' ? 'Name' : 'Name + Nummer'} (${t.pos})`, detail: t.names.slice(0, 300), qty: t.n, price: teamUnit(pricing, t.what) });
  if (i.discount?.pct) {
    const textil = i.lines.reduce((s, l) => s + l.sum, 0);
    lines.push({ text: `Willkommensrabatt ${i.discount.pct} %`, detail: `Code ${i.discount.code} · auf Textilien`, qty: 1, price: -Math.round(textil * i.discount.pct) / 100 });
  }
  // Versand nach Kalkulation (Admin → Veredelung): Pauschale, frei ab Warenwert
  const goods = lines.reduce((x, l) => x + l.qty * l.price, 0);
  const sh = pricing.shipping ?? { flat: 0, freeFrom: 0 };
  const shipping = sh.flat > 0 && !(sh.freeFrom > 0 && goods >= sh.freeFrom) ? sh.flat : 0;
  return { lines, shipping, note: '', validDays: 14, createdAt: new Date().toISOString(), vat: Number(process.env.MWST_PERCENT ?? 19) };
}

/* ---------- Referenzen (öffentlich auf der Startseite) ---------- */
export type Reference = { id: string; title: string; text: string; imageId?: string | null; imageName?: string | null; tag?: string; /** Wo zeigen: Artikel-Nr., Kategorien oder Marken, kommagetrennt */ match?: string };
const REFS = path.join(DATA, 'referenzen.json');
export const listReferences = () => readJSON<Reference[]>(REFS, []);
export const saveReferences = (r: Reference[]) => writeJSON(REFS, r);
/** Referenzen für Artikel/Kategorie: zuerst passende (Artikel-Nr., Kategorie, Marke, Stichwort), sonst die neuesten mit Foto */
export function refsFor(o: { sku?: string; id?: string; category?: string; categorySlug?: string; brand?: string }, n = 3): Reference[] {
  const all = listReferences().filter((r) => r.imageId);
  const keys = [o.sku, o.id, o.category, o.categorySlug, o.brand].filter(Boolean).map((x) => String(x).toLowerCase());
  const hit = all.filter((r) => (r.match ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean).some((m) => keys.includes(m)));
  const rest = all.filter((r) => !hit.includes(r) && !(r.match ?? '').trim());
  return [...hit, ...rest].slice(0, n);
}

/* ---------- Ansprechpartner (öffentlich im Warenkorb / Artikel) ---------- */
export type ContactPerson = { name: string; role: string; phone: string; email: string; text: string; photoId?: string | null; hours?: string };
const CONTACT = path.join(DATA, 'ansprechpartner.json');
export const getContactPerson = () => { const c = readJSON<ContactPerson | null>(CONTACT, null); return c && /2648097/.test(c.phone) ? { ...c, phone: '030 40719258' } : c; };
export const saveContactPerson = (c: ContactPerson | null) => writeJSON(CONTACT, c);

/* ---------- Zugangsanfragen (von der Startseite) ---------- */
export type AccessRequest = { id: string; date: string; name: string; company: string; email: string; phone: string; type: string; message: string; done?: boolean;
  /** Preisanfrage ohne Zugang */ kind?: 'zugang' | 'preis'; category?: string; qty?: string; deco?: string; sample?: boolean; logoId?: string; logoName?: string;
  /** Odoo CRM */ odooLeadId?: number | null; odooTries?: number };
const AREQ = path.join(DATA, 'zugangsanfragen.json');
export const listAccessRequests = () => readJSON<AccessRequest[]>(AREQ, []);
export function saveAccessRequests(r: AccessRequest[], opts: { fromOdoo?: boolean } = {}) {
  writeJSON(AREQ, r.slice(-1000));
  if (!opts.fromOdoo && process.env.ODOO_URL) import('./odoo-sync').then((m) => m.scheduleLeads()).catch(() => {});
}

/* ---------- Newsletter (Double-Opt-in) + Willkommensrabatt ---------- */
export type Subscriber = {
  id: string; email: string; type: string; date: string; token: string;
  confirmed: boolean; confirmedAt?: string | null; unsubscribedAt?: string | null;
  /** persönlicher Rabattcode – erst nach Bestätigung */
  code?: string | null; usedAt?: string | null; usedIn?: string | null;
};
const NL = path.join(DATA, 'newsletter.json');
export const listSubscribers = () => readJSON<Subscriber[]>(NL, []);
export const saveSubscribers = (l: Subscriber[]) => writeJSON(NL, l);
/** Rabattstufen: NEWSLETTER_TIERS="10:45,20:90,30:155" (Prozent:ab Netto-Warenwert) */
export function discountTiers(): { pct: number; min: number }[] {
  return (process.env.NEWSLETTER_TIERS ?? '10:45,20:90,30:155').split(',').map((x) => x.split(':').map(Number))
    .filter(([p, m]) => p > 0 && p < 90 && m >= 0).map(([pct, min]) => ({ pct, min })).sort((a, b) => a.min - b.min);
}
export const discountFor = (net: number) => [...discountTiers()].reverse().find((t) => net >= t.min)?.pct ?? 0;
/** gültiger, noch nicht eingelöster Code? */
export function validCode(code: string) {
  const c = String(code ?? '').trim().toUpperCase();
  if (!/^ET-[A-Z0-9]{6}$/.test(c)) return null;
  return listSubscribers().find((s) => s.code === c && s.confirmed && !s.unsubscribedAt && !s.usedAt) ?? null;
}

/* ---------- Bewertungen (nur verifizierte Käufer) ---------- */
export type Review = {
  id: string; productId: string | null; /** null = Bewertung des Shops/Services */
  sku?: string; productName?: string;
  name: string; company?: string; rating: number; title: string; text: string;
  date: string; inquiryNo: string; status: 'pending' | 'approved' | 'rejected'; reply?: string;
  /** wie die Bewertung zu uns kam (Formular = leer) */
  source?: 'formular' | 'email' | 'telefon' | 'persoenlich';
  /** Gegenleistung erhalten (z. B. kostenloses Testprodukt) – wird öffentlich gekennzeichnet */
  incentive?: string | null;
};
const REV = path.join(DATA, 'bewertungen.json');
export const listReviews = () => readJSON<Review[]>(REV, []);
export const saveReviews = (r: Review[]) => writeJSON(REV, r);
