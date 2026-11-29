import { NextResponse } from 'next/server';
import { odooEnabled } from '@/lib/odoo';
import { handleWebhook, odooLog } from '@/lib/odoo-sync';
import { odooWebhookKey } from '@/lib/odoo-key';

export const dynamic = 'force-dynamic';

/**
 * Odoo → Shop in Echtzeit: In Odoo eine Automatisierungsregel mit Aktion „Webhook-Benachrichtigung senden“
 * auf Verkaufsauftrag bzw. Rechnung anlegen, URL: {SHOP_URL}/api/odoo/webhook?key=… (siehe Admin → System → Odoo)
 */
export async function POST(req: Request) {
  const key = new URL(req.url).searchParams.get('key') ?? '';
  if (!odooEnabled()) return NextResponse.json({ error: 'Odoo nicht eingerichtet.' }, { status: 404 });
  if (key !== odooWebhookKey()) return NextResponse.json({ error: 'Nicht erlaubt.' }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  // sofort antworten, Abgleich im Hintergrund (Odoo wartet nicht lange)
  handleWebhook(body).catch((e) => odooLog(`Webhook: ${e?.message ?? e}`, true));
  return NextResponse.json({ ok: true });
}
