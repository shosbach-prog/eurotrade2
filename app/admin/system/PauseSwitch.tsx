'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

export default function PauseSwitch({ on, since, message }: { on: boolean; since: string | null; message: string | null }) {
  const router = useRouter();
  const [msg, setMsg] = useState(message ?? '');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState('');
  const save = async (next: boolean) => {
    if (!next && !confirm('Shop wieder für alle Besucher öffnen?')) return;
    setBusy(true); setRes('');
    const r = await fetch('/api/admin/pause', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: next, message: msg }) });
    const d = await r.json().catch(() => ({}));
    setBusy(false); setRes(d.text ?? d.error ?? 'Fehler'); router.refresh();
  };
  return (
    <div>
      <p style={{ marginTop: 0 }}>
        <span className={`st ${on ? 'st-neu' : 'st-angenommen'}`}>{on ? '⏸ Pausiert' : '● Geöffnet'}</span>
        {on && since && <span className="muted" style={{ fontSize: 13 }}> seit {new Date(since).toLocaleString('de-DE')}</span>}
      </p>
      <p className="muted" style={{ fontSize: 14 }}>Pausiert sehen Besucher nur eine Platzhalterseite mit Telefon und E-Mail. Sie als Admin sehen und nutzen weiterhin alles (Shop, Admin, Odoo). Erreichbar bleiben Impressum, Datenschutz sowie bereits verschickte Angebots- und Rechnungslinks. Bestellformulare, Google-Feed und Produkt-API sind solange aus.</p>
      <label style={{ fontSize: 14, fontWeight: 600 }}>Text auf der Platzhalterseite (optional)</label>
      <textarea value={msg} onChange={(e) => setMsg(e.target.value)} rows={2} maxLength={400} placeholder="Unser Shop für Teamwear und Firmenbekleidung mit Logo ist in Kürze wieder für Sie da." style={{ width: '100%', margin: '6px 0 10px' }} />
      <div className="deco-row">
        {on ? <button className="btn sm" disabled={busy} onClick={() => save(true)}>Text speichern</button> : <button className="btn sm" disabled={busy} onClick={() => save(true)}>Shop pausieren</button>}
        {on && <button className="btn alt sm" disabled={busy} onClick={() => save(false)}>Shop wieder öffnen</button>}
        <a className="alink" href="/admin/pause-vorschau" target="_blank" rel="noreferrer" style={{ fontSize: 14 }}>Platzhalterseite ansehen</a>
      </div>
      {res && <p className="ok" style={{ fontSize: 14, margin: '8px 0 0' }}>{res}</p>}
    </div>
  );
}
