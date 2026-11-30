import Link from 'next/link';
import { LogoMark, Wordmark } from './Logo';

/** Platzhalterseite, solange der Shop pausiert ist */
export default function HoldPage({ domain, phone, email, message }: { domain: string; phone: string; email: string; message?: string | null }) {
  return (
    <main className="hold" id="inhalt">
      <div className="hold-card">
        <div className="hold-logo"><LogoMark size={56} /><Wordmark domain={domain} /></div>
        <h1>Wir bauen gerade um</h1>
        <p className="hold-lead">{message || 'Unser Shop für Teamwear und Firmenbekleidung mit Logo ist in Kürze wieder für Sie da.'}</p>
        <p>Sie haben eine dringende Anfrage? Wir sind weiterhin persönlich erreichbar:</p>
        <div className="hold-contact">
          <a href={`tel:+49${phone.replace(/\D/g, '').replace(/^0/, '')}`}><span aria-hidden>☎</span> {phone}</a>
          <a href={`mailto:${email}`}><span aria-hidden>✉</span> {email}</a>
        </div>
        <nav className="hold-legal" aria-label="Rechtliches"><Link href="/impressum">Impressum</Link> · <Link href="/datenschutz">Datenschutz</Link></nav>
      </div>
    </main>
  );
}
