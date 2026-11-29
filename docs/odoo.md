# Odoo-19-Schnittstelle

Verbindet den Shop mit Odoo 19 (Odoo Online oder selbst gehostet) über die **JSON-2-API**
(`POST /json/2/<modell>/<methode>`, API-Schlüssel als Bearer-Token). Für ältere Server gibt es
den Ausweichweg `ODOO_API=jsonrpc`.

## Was abgeglichen wird

| Richtung | Shop | Odoo |
|---|---|---|
| Shop → Odoo | Kunde einer Anfrage (Firma + Ansprechpartner) | Kontakte (`res.partner`) |
| Shop → Odoo | Kundenkonten mit E-Mail (Zugangscode = interne Referenz) | Kontakte |
| Shop → Odoo | Anfrage / Angebot mit allen Positionen, Veredelung, Versand, Rabatt | Angebot (`sale.order`), Kundenreferenz = Anfrage-Nr. |
| Shop → Odoo | Status „Angenommen / In Produktion / Geliefert“ | Auftrag bestätigen |
| Shop → Odoo | Status „Abgelehnt“ | Angebot stornieren |
| Shop → Odoo | Zugangs- und Preisanfragen von der Website | CRM-Verkaufschance (`crm.lead`) |
| Odoo → Shop | Auftrag bestätigt / storniert / vollständig geliefert | Status der Anfrage (Bewertungsmail läuft wie gewohnt) |
| Odoo → Shop | Rechnungen, Gutschriften, Zahlstatus | Anzeige im Admin und unter „Meine Anfragen“ mit PDF-/Bezahl-Link (Kundenportal) |

**Odoo ist führend für Rechnungen.** Im Admin erzeugt „Rechnung in Odoo erstellen“ bzw. „Abschlag 50 %“
die Rechnung in Odoo (Entwurf, außer `ODOO_INVOICE_AUTOPOST=true`). Buchen, Versand, Zahlungen und
Mahnungen laufen in Odoo. Die bisherigen Shop-Rechnungen bleiben lesbar.

Positionen: Gibt es in Odoo ein Produkt mit **interner Referenz = Shop-Artikelnummer**, wird es verwendet,
sonst die Platzhalter `ET-TEXTIL`, `ET-VEREDELUNG`, `ET-VERSAND`, `ET-RABATT` (werden automatisch angelegt,
Steuern = Standard-Umsatzsteuer der Firma). Nach der Bestätigung in Odoo ändert der Shop die Positionen
nicht mehr – Änderungen dann in Odoo.

## Einrichtung

1. Odoo: Apps **Verkauf**, **Rechnungsstellung/Buchhaltung** und **CRM** installieren.
   Externe API: Bei Odoo Online ist der API-Zugang nicht in jedem Tarif enthalten – bitte im eigenen Odoo-Tarif prüfen.
2. Odoo: Profil → Kontosicherheit → **Neuer API-Schlüssel** (am besten für einen eigenen Benutzer „Shop“ mit Rechten Verkauf/Buchhaltung/CRM).
3. Server: in `/opt/euro-trade-shop/.env` eintragen und `bash deploy.sh` ausführen:
   ```
   ODOO_URL=https://firma.odoo.com
   ODOO_DB=firma
   ODOO_API_KEY=…
   ```
4. Admin → System → **Odoo 19** → „Verbindung testen“, dann „Jetzt abgleichen“.
5. Echtzeit (empfohlen): in Odoo zwei Automatisierungsregeln (Verkaufsauftrag, Rechnung) mit Aktion
   „Webhook-Benachrichtigung senden“ an die URL aus Admin → System → Odoo. Ohne Webhook gleicht der
   tägliche Lauf (`/api/cron`) ab.

Website-Anfragen werden ab dem ersten Kontakt mit Odoo übertragen (plus die letzten 24 h, oder ab `ODOO_LEADS_SINCE=JJJJ-MM-TT`).
Fehler stehen bei der Anfrage und im Protokoll unter Admin → System → Odoo; fehlgeschlagene Übertragungen holt der nächste Lauf nach.

## Code

- `lib/odoo.ts` – API-Client (JSON-2 / JSON-RPC)
- `lib/odoo-sync.ts` – Abgleich-Logik
- `app/api/admin/odoo` – Admin-Aktionen · `app/api/odoo/webhook` – Webhook aus Odoo
