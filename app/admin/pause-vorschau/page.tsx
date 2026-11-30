import type { Metadata } from 'next';
import HoldPage from '@/components/HoldPage';
import { holdState } from '@/lib/hold';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Platzhalterseite (Vorschau)', robots: { index: false, follow: false } };

/** So sehen Besucher den Shop, solange er pausiert ist */
export default function PauseVorschau() {
  return <div className="hold-preview"><HoldPage domain={process.env.SHOP_DOMAIN ?? 'euro-trade.com'} phone={process.env.BERATUNG_TELEFON ?? '030 40719258'} email={process.env.CONTACT_EMAIL ?? 'info@euro-trade.com'} message={holdState().message} /></div>;
}
