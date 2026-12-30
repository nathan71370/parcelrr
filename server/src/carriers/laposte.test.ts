import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TrackError } from './index.ts';
import { createLaPosteTracker, readShipment } from './laposte.ts';

const TZ = 'Europe/Paris';
const shipment = (event: { code: string; label: string; date: string }[], more: object = {}) => ({ idShip: '6A12345678901', holder: 4, product: 'colissimo', isFinal: false, event, ...more });

test('the last event decides the status', () => {
  const r = readShipment(shipment([
    { code: 'MD2', label: 'Votre colis est en cours de livraison', date: '2026-12-10T07:12:00+01:00' },
    { code: 'ET1', label: 'Votre colis est en cours d’acheminement', date: '2026-12-09T22:00:00+01:00' },
    { code: 'PC1', label: 'Votre colis a été pris en charge', date: '2026-12-08T18:00:00+01:00' },
  ], { estimDate: '2026-12-10T00:00:00+01:00', url: 'https://www.laposte.fr/outils/suivre-vos-envois?code=6A12345678901' }), TZ);
  assert.equal(r.status, 'out_for_delivery');
  assert.equal(r.expectedDate, '2026-12-10');
  assert.equal(r.carrier, 'colissimo');
  assert.equal(r.events.length, 3);
  assert.equal(r.events[0].status, 'out_for_delivery');
  assert.equal(r.deliveredDate, null);
});

test('a parcel being prepared for its round at the delivery site is out for delivery', () => {
  // What Colissimo really sends on the morning of the delivery: MD1, never MD2.
  const r = readShipment(shipment([
    { code: 'MD1', label: 'Votre colis est sur son site de distribution. Nous le préparons pour le mettre en livraison.', date: '2026-12-10T08:34:00+01:00' },
    { code: 'ET1', label: 'Votre colis est en transit sur nos plateformes logistiques.', date: '2026-12-09T07:54:00+01:00' },
  ]), TZ);
  assert.equal(r.status, 'out_for_delivery');
});

test('delivered, waiting at a pickup point, returned', () => {
  const d = readShipment(shipment([{ code: 'DI1', label: 'Votre colis est livré', date: '2026-12-10T23:30:00+01:00' }], { isFinal: true, holder: 3 }), TZ);
  assert.deepEqual([d.status, d.deliveredDate, d.carrier], ['delivered', '2026-12-10', 'chronopost']);
  const p = readShipment(shipment([{ code: 'AG1', label: 'Disponible en point de retrait', date: '2026-12-10T10:00:00+01:00' }], { contextData: { removalPoint: { name: 'TABAC DE LA GARE' } } }), TZ);
  assert.deepEqual([p.status, p.pickupPoint], ['pickup', 'TABAC DE LA GARE']);
  assert.equal(readShipment(shipment([{ code: 'DI2', label: 'Distribué à l’expéditeur', date: '2026-12-10T10:00:00+01:00' }], { isFinal: true }), TZ).status, 'returned');
  assert.equal(readShipment(shipment([]), TZ).status, 'pending');
});

test('the API is asked with the key, and its errors are sorted', async () => {
  const calls: { url: string; key: string | null }[] = [];
  const answer = (status: number, body: unknown) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), key: new Headers(init?.headers).get('x-okapi-key') });
    return new Response(body === null ? 'not json' : JSON.stringify(body), { status });
  }) as typeof fetch;
  const ok = createLaPosteTracker({ apiKey: 'KEY', fetch: answer(200, { shipment: shipment([{ code: 'ET1', label: 'En route', date: '2026-12-09T22:00:00+01:00' }]) }) });
  assert.equal((await ok('6A12345678901', { lang: 'fr', timeZone: TZ })).status, 'in_transit');
  assert.deepEqual(calls[0], { url: 'https://api.laposte.fr/suivi/v2/idships/6A12345678901?lang=fr_FR', key: 'KEY' });
  const kind = async (status: number, body: unknown) => {
    try { await createLaPosteTracker({ apiKey: 'KEY', fetch: answer(status, body) })('6A12345678901', { lang: 'en', timeZone: TZ }); } catch (e) { return (e as TrackError).kind; }
    return 'no error';
  };
  assert.equal(await kind(404, null), 'not_found');
  assert.equal(await kind(401, { code: 'UNAUTHORIZED' }), 'invalid_key');
  assert.equal(await kind(429, {}), 'quota');
  assert.equal(await kind(400, { returnCode: 400 }), 'invalid_number');
  assert.equal(await kind(500, {}), 'unavailable');
  await assert.rejects(() => ok('TOO-SHORT', { lang: 'fr', timeZone: TZ }), /invalid_number/);
});

test('"being prepared by the sender" dated later than real scans is the first step, not the latest news', () => {
  // Chronopost dates DR1 at the moment it announces for the delivery: the parcel must not go back to "announced".
  const r = readShipment(shipment([
    { code: 'DR1', label: "Colis en cours de préparation chez l'expéditeur", date: '2026-12-10T12:00:00+01:00' },
    { code: 'MD1', label: 'Colis en cours de livraison par le livreur', date: '2026-12-10T07:21:00+01:00' },
    { code: 'ET1', label: "Colis en cours d'acheminement", date: '2026-12-09T10:53:00+01:00' },
  ], { holder: 3 }), TZ);
  assert.equal(r.status, 'out_for_delivery');
  const sorted = [...r.events].sort((a, b) => b.at - a.at);
  assert.deepEqual(sorted.map((e) => e.status), ['out_for_delivery', 'in_transit', 'info_received']);
  assert.ok(sorted[2].at < Date.parse('2026-12-09T10:53:00+01:00'));
});
