import assert from 'node:assert/strict';
import { test } from 'node:test';
import { instantIn } from '../dates.ts';
import { TrackError } from './index.ts';
import { createGlsTracker, glsRefIn, readCommand, readWindow } from './gls.ts';

const TZ = 'Europe/Paris';
const REF = 'abcDEF123456abcDEF123456abcDEF123456abcDEF123456';
const KEY = '0123456789ABCDEF0123456789ABCDEF';
const command = (statut: string, events: [string, string][], more: object = {}) => ({
  colis: { trackid: '00ABCD1E', statutColis: statut, dateTheoriqueLivraison: '2026-12-14 00:00:00.0' },
  evenements: events.map(([typeEvenement, datecreation]) => ({ typeEvenement, datecreation })),
  linkTF: 'https://gls.tf/aBcD1234', ...more,
});

test('the key of a parcel is read in the links of a GLS mail, and nowhere else', () => {
  assert.equal(glsRefIn(['https://gls-group.eu/FR/fr/home', `https://moncolis.gls-france.com/fr/${REF}?TEMPLATE=X&redirectTf=true`]), REF);
  assert.equal(glsRefIn([`https://moncolis.gls-france.example/fr/${REF}`, `http://moncolis.gls-france.com/fr/${REF}`, 'https://moncolis.gls-france.com/fr/short']), null);
});

test('wall-clock times are read in their time zone, in winter and in summer', () => {
  assert.equal(instantIn('2026-12-14 07:51:45.0', TZ), Date.parse('2026-12-14T06:51:45Z'));
  assert.equal(instantIn('2026-07-01 12:00:00', TZ), Date.parse('2026-07-01T10:00:00Z'));
  assert.equal(instantIn('0001-01-01 00:00:00.0', TZ), null);
});

test('an answer gives the status, the events and the planned day', () => {
  const r = readCommand(command('TRV', [['TRV', '2026-12-14 07:51:45.0'], ['REC', '2026-12-14 06:41:51.0'], ['TRA', '2026-12-12 04:06:54.0'], ['CON', '2026-12-11 12:12:58.0'], ['???', 'never']]), 'fr', TZ);
  assert.deepEqual([r.status, r.expectedDate, r.events.length], ['out_for_delivery', '2026-12-14', 4]);
  assert.deepEqual(r.events.map((e) => e.status), ['out_for_delivery', 'in_transit', 'in_transit', 'info_received']);
  assert.equal(r.events[0].text, 'En cours de livraison');
  assert.equal(r.events[0].at, Date.parse('2026-12-14T06:51:45Z'));
  const d = readCommand(command('LIV', [['LIV', '2026-12-14 11:02:00.0']]), 'en', TZ);
  assert.deepEqual([d.status, d.deliveredDate, d.expectedDate, d.events[0].text], ['delivered', '2026-12-14', null, 'Parcel delivered']);
  assert.equal(readCommand(command('LIP', []), 'fr', TZ).status, 'pickup');
  assert.equal(readCommand(command('NLI', []), 'fr', TZ).status, 'problem');
  assert.equal(readCommand(command('RET', []), 'fr', TZ).status, 'returned');
  // A code this file does not know is a parcel still on its way.
  assert.equal(readCommand(command('ZZZ', [['ZZZ', '2026-12-12 10:00:00.0']]), 'fr', TZ).status, 'in_transit');
});

test('a time window must be two instants in order', () => {
  assert.deepEqual(readWindow({ dateMin: '2026-12-14T09:40:00+00:00', dateMax: '2026-12-14T11:25:00+00:00' }), { from: Date.parse('2026-12-14T09:40:00Z'), to: Date.parse('2026-12-14T11:25:00Z') });
  for (const bad of [null, {}, { dateMin: 'x', dateMax: 'y' }, { dateMin: '2026-12-14T11:00:00Z', dateMax: '2026-12-14T10:00:00Z' }, { dateMin: '2026-12-14T11:00:00Z', dateMax: '2026-12-17T10:00:00Z' }]) assert.equal(readWindow(bad), null);
});

/** A fake network: answers by address, and remembers what was asked. */
function network(routes: Record<string, (init?: RequestInit) => Response>) {
  const asked: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push(`${init?.method ?? 'GET'} ${url}`);
    const route = routes[url];
    return route ? route(init) : new Response('nope', { status: 404 });
  }) as typeof fetch;
  return { f, asked };
}
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, ...init });
const API = `https://public.infra-prod.prod.cloud.fr.gls-group.com/consignee-ws/api/v1/command/${REF}`;
const HOPS = {
  'https://gls.tf/aBcD1234': () => new Response(null, { status: 301, headers: { location: 'https://gls.proxipick.com/tracking/short/aBcD1234' } }),
  'https://gls.proxipick.com/tracking/short/aBcD1234': () => new Response('', { headers: { refresh: `0;url=https://gls.proxipick.com/fr/tracking/${KEY}?utm_medium=mail` } }),
};
const ETA = { dateMin: '2026-12-14T09:40:00+00:00', dateMax: '2026-12-14T11:25:00+00:00' };

test('on the day of delivery the tracker brings the time window back', async () => {
  const known = network({ [API]: () => json(command('TRV', [['TRV', '2026-12-14 07:51:45.0']])), ...HOPS, [`https://gls.proxipick.com/api/track?orderKey=${KEY}`]: () => json({ order: { etaAvailable: true, lastKnownEta: ETA } }) });
  const r = await createGlsTracker({ fetch: known.f })('00ABCD1E', { lang: 'fr', timeZone: TZ, ref: REF });
  assert.deepEqual([r.status, r.slot], ['out_for_delivery', { from: Date.parse('2026-12-14T09:40:00Z'), to: Date.parse('2026-12-14T11:25:00Z') }]);
  assert.equal(known.asked.some((a) => a.startsWith('POST')), false);

  // Not computed yet: asked the way the page does.
  const fresh = network({ [API]: () => json(command('TRV', [])), ...HOPS, [`https://gls.proxipick.com/api/track?orderKey=${KEY}`]: () => json({ order: { etaAvailable: true, lastKnownEta: null } }), [`https://gls.proxipick.com/backend/api/public/orders/${KEY}/subscribe_eta`]: () => json(ETA) });
  assert.deepEqual((await createGlsTracker({ fetch: fresh.f })('00ABCD1E', { lang: 'fr', timeZone: TZ, ref: REF })).slot, { from: Date.parse('2026-12-14T09:40:00Z'), to: Date.parse('2026-12-14T11:25:00Z') });
  assert.equal(fresh.asked.at(-1), `POST https://gls.proxipick.com/backend/api/public/orders/${KEY}/subscribe_eta`);
});

test('the window is only asked on the round, only from the known hosts, and its failure keeps the tracking', async () => {
  const before = network({ [API]: () => json(command('REC', [['REC', '2026-12-14 06:41:51.0']])) });
  const r = await createGlsTracker({ fetch: before.f })('00ABCD1E', { lang: 'fr', timeZone: TZ, ref: REF });
  assert.deepEqual([r.status, r.slot, before.asked.length], ['in_transit', undefined, 1]);

  const elsewhere = network({ [API]: () => json(command('TRV', [], { linkTF: 'https://evil.example/aBcD1234' })) });
  assert.equal((await createGlsTracker({ fetch: elsewhere.f })('00ABCD1E', { lang: 'fr', timeZone: TZ, ref: REF })).slot, null);
  assert.equal(elsewhere.asked.length, 1);

  const away = network({ [API]: () => json(command('TRV', [])), 'https://gls.tf/aBcD1234': () => new Response(null, { status: 301, headers: { location: 'https://evil.example/x' } }) });
  assert.equal((await createGlsTracker({ fetch: away.f })('00ABCD1E', { lang: 'fr', timeZone: TZ, ref: REF })).slot, null);

  const down = network({ [API]: () => json(command('TRV', [])), 'https://gls.tf/aBcD1234': () => { throw new Error('offline'); } });
  const kept = await createGlsTracker({ fetch: down.f })('00ABCD1E', { lang: 'fr', timeZone: TZ, ref: REF });
  assert.deepEqual([kept.status, kept.slot], ['out_for_delivery', undefined]);
});

test('without a key, or with an answer that is not a parcel, the tracker says so', async () => {
  const net = network({ [API]: () => json({}) });
  await assert.rejects(createGlsTracker({ fetch: net.f })('00ABCD1E', { lang: 'fr', timeZone: TZ }), (e) => e instanceof TrackError && e.kind === 'not_found');
  await assert.rejects(createGlsTracker({ fetch: net.f })('00ABCD1E', { lang: 'fr', timeZone: TZ, ref: REF }), (e) => e instanceof TrackError && e.kind === 'not_found');
  const broken = network({ [API]: () => new Response('oops', { status: 500 }) });
  await assert.rejects(createGlsTracker({ fetch: broken.f })('00ABCD1E', { lang: 'fr', timeZone: TZ, ref: REF }), (e) => e instanceof TrackError && e.kind === 'unavailable');
});
