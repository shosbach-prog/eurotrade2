import OdooButton from '@/components/OdooButton';
import { eur } from '@/lib/format';
import { odooMoveUrl, odooOrderUrl, odooStateLabel, pushesFrom } from '@/lib/odoo-sync';
import type { Inquiry } from '@/lib/store';

const PAY: Record<string, string> = { not_paid: 'offen', partial: 'teilweise bezahlt', in_payment: 'in Zahlung', paid: 'bezahlt', reversed: 'storniert', invoicing_legacy: 'Altbestand', blocked: 'gesperrt' };
const TYPE: Record<string, string> = { out_invoice: 'Rechnung', out_refund: 'Gutschrift' };
const fmt = (d?: string | null) => (d ? new Date(d).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' }) : '–');

/** Odoo-Verknüpfung einer Anfrage: Auftrag, Status, Rechnungen (Odoo führt die Rechnungen) */
export default function OdooPanel({ i }: { i: Inquiry }) {
  const o = i.odoo;
  const invs = o?.invoices ?? [];
  const confirmed = o?.state === 'sale' || o?.state === 'done';
  return (
    <div className="box odoo-box">
      <p style={{ margin: 0 }}>
        {o?.orderId
          ? <>Auftrag <a className="alink" href={odooOrderUrl(o.orderId)} target="_blank" rel="noreferrer"><b>{o.orderName}</b></a> · <span className={`st ${confirmed ? 'st-angenommen' : o.state === 'cancel' ? 'st-abgelehnt' : 'st-angebot'}`}>{odooStateLabel(o.state)}</span>{o.delivery && <span className="muted"> · Lieferung: {o.delivery === 'full' ? 'vollständig' : o.delivery === 'partial' ? 'teilweise' : o.delivery === 'started' ? 'begonnen' : 'offen'}</span>}</>
          : <span className="muted">Noch nicht in Odoo – wird als Entwurf übertragen, sobald bestellt ist ({pushesFrom().join(', ')}).</span>}
      </p>
      {o?.files && Object.keys(o.files).length > 0 && <p className="muted" style={{ margin: '6px 0 0', fontSize: 13 }}>📎 {Object.keys(o.files).length} Datei(en) am Odoo-Auftrag (Logos, Vorschauen, Druckdateien)</p>}
      {o?.error && <p className="err" style={{ margin: '8px 0 0', fontSize: 14 }}>⚠ {o.error}</p>}
      {invs.length > 0 && <ul className="odoo-inv">{invs.map((v) => (
        <li key={v.id}>
          <a className="alink" href={odooMoveUrl(v.id)} target="_blank" rel="noreferrer"><b>{v.name}</b></a> {TYPE[v.type] ?? v.type} · {eur(v.total)}
          {' · '}<span className={`st ${v.state !== 'posted' ? 'st-neu' : ['paid', 'in_payment'].includes(v.payment) ? 'st-angenommen' : 'st-angebot'}`}>{v.state === 'draft' ? 'Entwurf' : v.state === 'cancel' ? 'storniert' : PAY[v.payment] ?? v.payment}</span>
          {v.state === 'posted' && v.residual > 0 && v.residual < v.total && <span className="muted"> · offen {eur(v.residual)}</span>}
          {v.due && v.state === 'posted' && !['paid', 'in_payment', 'reversed'].includes(v.payment) && <span className="muted"> · fällig {new Date(v.due).toLocaleDateString('de-DE')}</span>}
          {v.url && <> · <a className="alink" href={v.url} target="_blank" rel="noreferrer">Kundenlink/PDF</a></>}
        </li>))}</ul>}
      <div className="deco-row" style={{ marginTop: 10 }}>
        <OdooButton action="push" no={i.no} label={o?.orderId ? 'Erneut abgleichen' : 'In Odoo anlegen'} busyLabel="Überträgt …" />
        {o?.orderId && <OdooButton action="pull" no={i.no} label="Aus Odoo abrufen" busyLabel="Ruft ab …" />}
        {o?.orderId && (o.state === 'draft' || o.state === 'sent') && <span className="muted" style={{ fontSize: 13 }}>Entwurf – in Odoo prüfen und bestätigen, danach Rechnung</span>}
        {o?.state === 'sale' && o.invoiceStatus !== 'invoiced' && <>
          <OdooButton action="invoice" no={i.no} className="btn sm" label="Rechnung in Odoo erstellen" busyLabel="Erstellt …" />
          <OdooButton action="invoice" no={i.no} pct={50} label="Abschlag 50 %" busyLabel="Erstellt …" />
        </>}
      </div>
      <p className="muted" style={{ fontSize: 12.5, margin: '8px 0 0' }}>Bestellungen gehen automatisch als Entwurf an Odoo, inkl. Lieferadresse, Veredelung und Dateien. Änderungen im Shop werden übernommen, solange der Entwurf in Odoo nicht bearbeitet oder bestätigt wurde. Rechnungen und Zahlungen führt Odoo. Zuletzt übertragen: {fmt(o?.syncedAt)} · abgerufen: {fmt(o?.pulledAt)}</p>
    </div>
  );
}
