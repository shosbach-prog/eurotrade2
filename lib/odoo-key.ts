import 'server-only';
import crypto from 'node:crypto';
import { cronKey } from './followup';

/** Schlüssel für den Odoo-Webhook: ODOO_WEBHOOK_KEY oder abgeleitet vom Cron-Schlüssel des Servers */
export const odooWebhookKey = () => (process.env.ODOO_WEBHOOK_KEY ?? '').trim() || crypto.createHash('sha256').update(`odoo:${cronKey()}`).digest('hex').slice(0, 40);
