# Odoo-19-Schnittstelle

Verbindet den Shop mit Odoo 19 (Odoo.sh, Odoo Online oder selbst gehostet) über die **JSON-2-API**
(`POST /json/2/<modell>/<methode>`, API-Schlüssel als Bearer-Token). Ausweichweg: `ODOO_API=jsonrpc`.

## Grundsätze

- **Artikel erst bei der ersten Bestellung.** Der L-Shop-Katalog wird nicht nach Odoo importiert. Eine Textil-Variante (Artikel + Farbe + Größe) wird erst angelegt, wenn sie zum ersten Mal bestellt wird.
- **Vorhandene Artikel werden erkannt und nie verändert.** Reihenfolge der Suche:
  1. Lieferanten-Preisliste (`product.supplierinfo`) mit der Lieferanten-Artikelnummer der Variante
  2. Interne Referenz (`default_code`) bzw. EAN (`barcode`)
  3. Vorhandener Großhandelsartikel mit Varianten: Vorlage mit Shop-Artikelnummer als interner Referenz + Attributwerte Farbe und Größe

  Erst wenn nichts passt, wird ein neuer Artikel angelegt: Kategorie „Shop-Textilien (automatisch)“, Lieferant L-SHOP mit Lieferanten-Artikelnummer, aktueller Einkaufspreis. Nur bei diesen selbst angelegten Artikeln hält der Shop den Einkaufspreis aktuell.
- **Lieferanten-Artikelnummer der Variante:** aus dem L-Shop-Feed (Spalte Variantennummer/EAN, siehe `scripts/feed-lib.mjs`), sonst eindeutig gebildet aus `ARTIKELNR-FARBE-GRÖSSE` (z. B. `AQ010-BLACK-XL`).
- **Keine Dubletten:** Kunden über Kundennummer (Zugangscode), dann E-Mail, dann Firmenname. Bestehende Kundendaten werden nicht überschrieben, nur leere Felder ergänzt. Weicht die Lieferadresse ab, wird eine Lieferadresse unter der Firma angelegt bzw. wiederverwendet.
- **Jede Bestellung nur einmal:** Kundenreferenz = Anfrage-Nr. Dazu kommen eine gespeicherte Auftrags-ID und eine Sperre je Bestellung gegen gleichzeitige Übertragungen. Dateien werden nur einmal angehängt.
- **Verkaufsaufträge als Entwurf.** Übertragen wird, sobald bestellt ist (Angebot angenommen, Vorkasse oder PayPal bezahlt). Bestätigt wird in Odoo (oder automatisch mit `ODOO_AUTO_CONFIRM=true`). Wurde der Entwurf in Odoo bearbeitet oder bestätigt, überschreibt der Shop ihn nicht mehr und vermerkt das im Verlauf.
- **Veredelung:** Jede Textilzeile enthält Verfahren, Positionen mit Größe, Logo-/Textangaben, Kundenhinweis und Namensliste. Kundenlogos, Motiv-Vorschauen, Korrekturabzüge und Druckdateien hängen als Anhänge am Auftrag.
- **Preise und Verfügbarkeit:** Verkaufspreise aus dem Angebot. Gegen den aktuellen L-Shop-Stand geprüft werden Bestand je Farbe/Größe, Auslauf, nicht mehr im Sortiment und ein geänderter Einkaufspreis. Abweichungen erscheinen als interne Notiz am Odoo-Auftrag und im Shop-Verlauf.
- **Odoo ist führend für Rechnungen.** Im Admin erzeugen „Rechnung in Odoo erstellen“ bzw. „Abschlag 50 %“ die Rechnung, erst nach Bestätigung des Auftrags in Odoo. Rechnungen, Zahlstatus und Kundenportal-Link erscheinen im Admin und unter „Meine Anfragen“.
- Zugangs- und Preisanfragen der Website → CRM (inkl. Logo).

## Einrichtung (Odoo.sh)

1. Apps **Verkauf**, **Einkauf** (für Lieferanten-Preislisten), **Rechnungsstellung** und **CRM** installieren.
2. Beim API-Benutzer einen API-Schlüssel anlegen (Profil → Kontosicherheit → Neuer API-Schlüssel). Benötigte Rechte: Verkauf (Benutzer), Einkauf, Lager/Produkte anlegen, Rechnungsstellung, CRM.
3. Server: in `/opt/euro-trade-shop/.env` eintragen und `bash deploy.sh` ausführen:
   ```
   ODOO_URL=https://firma.odoo.com          # Produktions-URL von Odoo.sh
   ODOO_DB=firma-main-1234567               # Datenbankname aus dem Odoo.sh-Dashboard
   ODOO_API_KEY=…
   ```
   Zum Testen erst auf einen Staging-Branch von Odoo.sh zeigen (eigene URL und Datenbank).
4. Admin → System → **Odoo 19** → „Verbindung testen“.
5. Echtzeit (empfohlen): in Odoo zwei Automatisierungsregeln (Verkaufsauftrag, Rechnung) mit Aktion
   „Webhook-Benachrichtigung senden“ an die URL aus Admin → System → Odoo. Ohne Webhook gleicht der tägliche Lauf ab.

Fehler stehen bei der Anfrage und im Protokoll unter Admin → System → Odoo. Fehlgeschlagene Übertragungen holt der nächste Lauf nach.

## Code

- `lib/odoo.ts` – API-Client (JSON-2 / JSON-RPC)
- `lib/odoo-sync.ts` – Abgleich: Kunden, Lieferadressen, Varianten, Aufträge, Dateien, Rechnungen, Leads
- `app/api/admin/odoo` – Admin-Aktionen · `app/api/odoo/webhook` – Webhook aus Odoo
