import { NextResponse } from 'next/server';
import { isAdmin } from '@/lib/customer';
import { holdState, setHold } from '@/lib/hold';

export const dynamic = 'force-dynamic';

/** Shop pausieren / wieder öffnen (Admin → System) */
export async function POST(req: Request) {
  if (!(await isAdmin())) return NextResponse.json({ error: 'Nicht angemeldet.' }, { status: 401 });
  const b = await req.json().catch(() => ({}));
  const message = typeof b.message === 'string' ? b.message.trim().slice(0, 400) || null : undefined;
  setHold(!!b.on, message);
  const s = holdState();
  return NextResponse.json({ ok: true, ...s, message: s.message, text: s.on ? 'Shop pausiert – Besucher sehen die Platzhalterseite.' : 'Shop ist wieder geöffnet.' });
}
