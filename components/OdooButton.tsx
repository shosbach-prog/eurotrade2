'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

/** Admin-Knopf für Odoo-Aktionen (Test, Abgleich, Auftrag senden/abrufen, Rechnung) */
export default function OdooButton({ action, no, pct, label, busyLabel = 'Bitte warten …', className = 'btn alt sm' }: { action: string; no?: string; pct?: number; label: string; busyLabel?: string; className?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ ok: boolean; t: string; url?: string } | null>(null);
  return (
    <span className="odoo-act">
      <button className={className} disabled={busy} onClick={async () => {
        setBusy(true); setRes(null);
        const r = await fetch('/api/admin/odoo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, no, pct }) });
        const d = await r.json().catch(() => ({}));
        setBusy(false);
        setRes(r.ok ? { ok: true, t: d.message ?? 'Erledigt', url: d.url } : { ok: false, t: d.error ?? `Fehler ${r.status}` });
        if (r.ok) router.refresh();
      }}>{busy ? busyLabel : label}</button>
      {res && <span className={res.ok ? 'ok' : 'err'} style={{ fontSize: 13 }}>{res.ok ? '✓ ' : '✗ '}{res.t}{res.url && <> · <a className="alink" href={res.url} target="_blank" rel="noreferrer">in Odoo öffnen</a></>}</span>}
    </span>
  );
}
