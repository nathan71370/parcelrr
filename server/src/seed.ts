// Fills an empty database with demo parcels: `npm run seed` (English) or `npm run seed fr`.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dayIn, DEFAULT_TIME_ZONE } from './dates.ts';
import { openDb } from './db.ts';
import type { Status } from './types.ts';

const fr = process.argv[2] === 'fr';
const here = fileURLToPath(new URL('.', import.meta.url));
const db = openDb(join(process.env.DATA_DIR ?? join(here, '..', '..', 'data'), 'parcelrr.db'));
if ((db.prepare('SELECT COUNT(*) AS n FROM parcels').get() as { n: number }).n) {
  console.error('The database already has parcels: delete data/parcelrr.db first.');
  process.exit(1);
}

const now = Date.now();
const H = 3_600_000;
const D = 24 * H;
const day = (offset: number) => dayIn(now + offset * D, process.env.PARCELRR_TZ ?? DEFAULT_TIME_ZONE);
type Demo = { number: string; carrier: string; merchant: string; title?: string; url: string; status: Status; expected?: number; delivered?: number; pickup?: string; code?: string; source?: string; events: [hoursAgo: number, status: Status | null, text: string, source: string][] };
const t = (en: string, f: string) => (fr ? f : en);

const demo: Demo[] = [
  { number: '6A04512345678', carrier: 'colissimo', merchant: t('The Book Corner', 'Le Coin des Livres'), url: 'https://www.laposte.fr/outils/suivre-vos-envois?code=6A04512345678', status: 'out_for_delivery', expected: 0, events: [
    [2, 'out_for_delivery', t('Your parcel is out for delivery', 'Votre colis est en cours de livraison'), 'carrier'],
    [14, 'in_transit', t('Your parcel arrived at the delivery site', 'Votre colis est arrivé sur le site de distribution'), 'carrier'],
    [38, 'in_transit', t('Your parcel was handed over to La Poste', 'Votre colis a été pris en charge par La Poste'), 'carrier'],
    [44, 'in_transit', t('Mail: Your order has shipped', 'Mail : Votre commande a été expédiée'), 'mail'],
  ] },
  { number: '402-7731945-2231167', carrier: 'amazon', merchant: 'Amazon', title: t('Desk lamp', 'Lampe de bureau'), url: 'https://www.amazon.fr/gp/your-account/ship-track?orderId=402-7731945-2231167', status: 'in_transit', expected: 0, events: [
    [20, 'in_transit', t('Mail: Your package has shipped', 'Mail : Votre colis a été expédié'), 'mail'],
  ] },
  { number: '31854672', carrier: 'mondialrelay', merchant: 'Vinted', title: t('Wool jumper', 'Pull en laine'), url: 'https://www.mondialrelay.fr/suivi-de-colis/?numeroExpedition=31854672', status: 'pickup', code: '441362', pickup: t('Station newsagent', 'Tabac de la Gare'), events: [
    [5, 'pickup', t('Mail: Your parcel is ready to collect', 'Mail : Votre colis est disponible en point relais'), 'mail'],
    [50, 'in_transit', t('Mail: Your parcel is on its way', 'Mail : Votre colis est en route'), 'mail'],
  ] },
  { number: 'XY482913765FR', carrier: 'chronopost', merchant: t('Green Thumb Nursery', 'Pépinière Main Verte'), url: 'https://www.chronopost.fr/tracking-no-cms/suivi-page?listeNumerosLT=XY482913765FR', status: 'in_transit', expected: 1, events: [
    [6, 'in_transit', t('In transit', 'Envoi en transit'), 'carrier'],
    [27, 'info_received', t('Shipment announced by the sender', 'Envoi annoncé par l’expéditeur'), 'carrier'],
  ] },
  { number: '1Z999AA10123456784', carrier: 'ups', merchant: t('Keys & Switches', 'Touches & Claviers'), title: t('Keyboard', 'Clavier'), url: 'https://www.ups.com/track?tracknum=1Z999AA10123456784', status: 'in_transit', expected: 3, events: [
    [30, 'in_transit', t('Mail: Your order is on its way', 'Mail : Votre commande est en route'), 'mail'],
  ] },
  { number: '09981234567890', carrier: 'dpd', merchant: t('Bike Workshop', 'Atelier Vélo'), url: 'https://trace.dpd.fr/fr/trace/09981234567890', status: 'problem', events: [
    [26, 'problem', t('Mail: Your parcel could not be delivered', 'Mail : Votre colis n’a pas pu être livré'), 'mail'],
    [70, 'in_transit', t('Mail: Your parcel has shipped', 'Mail : Votre colis a été expédié'), 'mail'],
  ] },
  { number: '8R41234567890', carrier: 'colissimo', merchant: t('Tea House', 'Maison de Thé'), url: 'https://www.laposte.fr/outils/suivre-vos-envois?code=8R41234567890', status: 'delivered', delivered: -1, events: [
    [22, 'delivered', t('Your parcel was delivered to your letterbox', 'Votre colis a été livré dans votre boîte aux lettres'), 'carrier'],
    [30, 'out_for_delivery', t('Your parcel is out for delivery', 'Votre colis est en cours de livraison'), 'carrier'],
    [60, 'in_transit', t('Your parcel was handed over to La Poste', 'Votre colis a été pris en charge par La Poste'), 'carrier'],
  ] },
  { number: '00340434161094042557', carrier: 'dhl', merchant: t('Camera Store', 'Photo Store'), title: t('Tripod', 'Trépied'), url: 'https://www.dhl.com/fr-fr/home/tracking.html?tracking-id=00340434161094042557', status: 'delivered', delivered: -4, events: [
    [96, 'delivered', t('Mail: Your parcel has been delivered', 'Mail : Votre colis a été livré'), 'mail'],
  ] },
];

for (const p of demo) {
  const last = p.events[0];
  const created = now - Math.max(...p.events.map((e) => e[0])) * H;
  const r = db.prepare('INSERT INTO parcels (number, carrier, title, merchant, url, status, expected_date, delivered_date, last_event, last_event_at, pickup_point, code, source, checked_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(p.number, p.carrier, p.title ?? null, p.merchant, p.url, p.status, p.expected !== undefined ? day(p.expected) : null, p.delivered !== undefined ? day(p.delivered) : null, last[2], now - last[0] * H, p.pickup ?? null, p.code ?? null, 'mail', last[3] === 'carrier' ? now : null, created, now - last[0] * H);
  for (const [ago, status, text, source] of p.events) db.prepare('INSERT INTO events (parcel_id, at, status, text, source) VALUES (?, ?, ?, ?, ?)').run(Number(r.lastInsertRowid), now - ago * H, status, text, source);
}
console.log(`${demo.length} demo parcels added.`);
