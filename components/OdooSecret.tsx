'use client';
import { useState } from 'react';

/** Webhook-URL mit geheimem Schlüssel: nie im Klartext anzeigen – nur auf Knopfdruck vom Server holen und kopieren */
export default function OdooSecret({ masked }: { masked: string }) {
  const [msg, setMsg] = useState('');
  return (
    <div className="odoo-secret">
      <code>{masked}</code>
      <button className="btn alt sm" onClick={async () => {
        setMsg('');
        const r = await fetch('/api/admin/odoo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'webhook-url' }) });
        const d = await r.json().catch(() => ({}));
        if (!d.url) { setMsg(d.error ?? 'Fehler'); return; }
        try { await navigator.clipboard.writeText(d.url); setMsg('✓ Kopiert – in Odoo einfügen'); } catch { setMsg('Kopieren nicht möglich (Browser erlaubt keine Zwischenablage)'); }
      }}>URL kopieren</button>
      {msg && <span className="muted" style={{ fontSize: 13 }}>{msg}</span>}
    </div>
  );
}
