import { NextResponse } from 'next/server';
import { isAdmin } from '@/lib/customer';
import { odooPing, odooEnabled, redact } from '@/lib/odoo';
import { createOdooInvoice, odooLog, pullInquiry, pushInquiry, pushesFrom, syncAll } from '@/lib/odoo-sync';
import { STATUS, getInquiry } from '@/lib/store';
import { odooWebhookKey } from '@/lib/odoo-key';
import { shopUrl } from '@/lib/mail';

export const dynamic = 'force-dynamic';

/** Admin: Odoo-Verbindung testen, abgleichen, Auftrag senden/abrufen, Rechnung in Odoo erzeugen */
export async function POST(req: Request) {
  if (!(await isAdmin())) return NextResponse.json({ error: 'Nicht angemeldet.' }, { status: 401 });
  if (!odooEnabled()) return NextResponse.json({ error: 'Odoo ist nicht eingerichtet (ODOO_URL, ODOO_API_KEY in .env).' }, { status: 400 });
  const b = await req.json().catch(() => ({}));
  try {
    if (b.action === 'test') {
      const r = await odooPing();
      const missing = r.modules ? ['sale', 'crm', 'account'].filter((m) => !r.modules!.includes(m)) : [];
      odooLog(`Verbindungstest ok (Odoo ${r.version || '?'}, ${r.api})`);
      return NextResponse.json({ ok: true, message: `Verbunden mit Odoo ${r.version || ''} (${r.api === 'json2' ? 'JSON-2-API' : 'JSON-RPC'}${r.db ? `, Datenbank ${r.db}` : ''}, Benutzer-ID ${r.uid})${missing.length ? ` · Fehlende Apps: ${missing.join(', ')}` : ''}`, info: r });
    }
    // Webhook-URL nur auf Anforderung (zum Kopieren), nie im Seitenquelltext
    if (b.action === 'webhook-url') return NextResponse.json({ ok: true, url: `${shopUrl()}/api/odoo/webhook?key=${odooWebhookKey()}` }, { headers: { 'Cache-Control': 'no-store' } });
    if (b.action === 'sync') return NextResponse.json({ ok: true, message: await syncAll() });
    const no = String(b.no ?? '');
    if (!getInquiry(no)) return NextResponse.json({ error: 'Anfrage nicht gefunden.' }, { status: 404 });
    if (b.action === 'push') {
      const l = await pushInquiry(no, { force: true });
      if (l?.error) return NextResponse.json({ error: l.error }, { status: 502 });
      if (l?.orderId) await pullInquiry(no);
      return NextResponse.json({ ok: true, message: l?.orderName ? `Odoo-Auftrag ${l.orderName} ist aktuell.` : `Wird erst übertragen, wenn bestellt ist (Status ${pushesFrom().map((s) => STATUS[s]).join(' / ')}).` });
    }
    if (b.action === 'pull') {
      const l = await pullInquiry(no);
      if (l?.error) return NextResponse.json({ error: l.error }, { status: 502 });
      return NextResponse.json({ ok: true, message: 'Aus Odoo aktualisiert.' });
    }
    if (b.action === 'invoice') {
      const pct = Number(b.pct) > 0 && Number(b.pct) < 100 ? Number(b.pct) : undefined;
      const r = await createOdooInvoice(no, pct);
      return NextResponse.json({ ok: true, message: 'Rechnung in Odoo erstellt.', url: r.url });
    }
    return NextResponse.json({ error: 'Unbekannte Aktion.' }, { status: 400 });
  } catch (e: any) {
    odooLog(`${b.action}${b.no ? ` ${b.no}` : ''}: ${e?.message ?? e}`, true);
    return NextResponse.json({ error: redact(e?.message ?? 'Odoo-Fehler') }, { status: 502 });
  }
}
