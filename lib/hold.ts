import 'server-only';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { DATA, readJSON, writeJSON } from './store';
import { isAdmin } from './customer';

/**
 * Shop pausiert („on hold“): Besucher sehen nur eine Platzhalterseite, der angemeldete Admin sieht alles.
 * Schalter im Admin → System. Ohne gespeicherten Schalter gilt SHOP_HOLD in der .env (Standard: an).
 */
type Hold = { on: boolean; since?: string | null; message?: string | null };
const FILE = path.join(DATA, 'hold.json');

export function holdState(): Hold {
  const f = readJSON<Hold | null>(FILE, null);
  if (f && typeof f.on === 'boolean') return f;
  return { on: (process.env.SHOP_HOLD ?? 'on').toLowerCase() !== 'off', since: null, message: null };
}
export const holdActive = () => holdState().on;
export function setHold(on: boolean, message?: string | null) {
  const prev = holdState();
  writeJSON(FILE, { on, since: on ? (prev.on && prev.since ? prev.since : new Date().toISOString()) : null, message: message ?? prev.message ?? null });
}

/** Seiten, die auch im Pausenmodus erreichbar bleiben: Admin, Pflichtangaben, bereits verschickte Angebots-/Rechnungslinks */
const OPEN = ['/admin', '/impressum', '/datenschutz', '/angebot', '/rechnung'];
export const holdOpenPath = (p: string) => OPEN.some((x) => p === x || p.startsWith(x + '/'));

/** Für öffentliche APIs/Feeds: im Pausenmodus 503 (Admin darf weiter) */
export async function holdGuard(): Promise<Response | null> {
  if (!holdActive() || (await isAdmin())) return null;
  return NextResponse.json({ error: 'Der Shop ist gerade pausiert – bitte später erneut versuchen.' }, { status: 503, headers: { 'Retry-After': '86400', 'Cache-Control': 'no-store' } });
}
