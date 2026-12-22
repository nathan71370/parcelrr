import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TrackError } from './index.ts';
import { createFedexTracker, readTrack } from './fedex.ts';

const TZ = 'Europe/Paris';
const scan = (eventType: string, eventDescription: string, date: string, city = '') => ({ eventType, eventDescription, date, scanLocation: { city, countryCode: city ? 'FR' : '' } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const answer = (track: object) => ({ output: { completeTrackResults: [{ trackingNumber: '123456789012', trackResults: [track] }] } });

test('the latest status decides, the scans are the history', () => {
  const r = readTrack({
    latestStatusDetail: { code: 'IT', statusByLocale: 'En transit' },
    dateAndTimes: [{ type: 'ESTIMATED_DELIVERY', dateTime: '2026-12-22T18:00:00+01:00' }],
    scanEvents: [
      scan('AR', 'Arrivé au centre FedEx', '2026-12-21T05:10:00+01:00', 'ROISSY'),
      scan('PU', 'Enlevé', '2026-12-18T16:00:00+01:00', 'EINDHOVEN'),
      scan('OC', 'Informations envoyées à FedEx', '2026-12-18T08:41:00+01:00'),
    ],
  }, TZ);
  assert.equal(r.status, 'in_transit');
  assert.equal(r.expectedDate, '2026-12-22');
  assert.equal(r.deliveredDate, null);
  assert.equal(r.events.length, 3);
  assert.equal(r.events[0].text, 'Arrivé au centre FedEx (ROISSY, FR)');
  assert.equal(r.events[2].status, 'info_received');
  assert.equal(r.slot, null);
});

test('out for delivery with a window of hours gives the slot', () => {
  const r = readTrack({
    latestStatusDetail: { code: 'OD' },
    estimatedDeliveryTimeWindow: { window: { begins: '2026-12-22T10:00:00+01:00', ends: '2026-12-22T14:00:00+01:00' } },
    scanEvents: [scan('OD', 'En cours de livraison', '2026-12-22T08:02:00+01:00', 'LYON')],
  }, TZ);
  assert.equal(r.status, 'out_for_delivery');
  assert.deepEqual(r.slot, { from: Date.parse('2026-12-22T10:00:00+01:00'), to: Date.parse('2026-12-22T14:00:00+01:00') });
  assert.equal(r.expectedDate, '2026-12-22');
});

test('delivered, held, exception and returned are told apart', () => {
  const delivered = readTrack({ latestStatusDetail: { code: 'DL' }, dateAndTimes: [{ type: 'ACTUAL_DELIVERY', dateTime: '2026-12-22T11:30:00+01:00' }], scanEvents: [scan('DL', 'Livré', '2026-12-22T11:30:00+01:00')] }, TZ);
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.deliveredDate, '2026-12-22');
  assert.equal(readTrack({ latestStatusDetail: { code: 'HL' } }, TZ).status, 'pickup');
  assert.equal(readTrack({ latestStatusDetail: { code: 'DE' } }, TZ).status, 'problem');
  assert.equal(readTrack({ latestStatusDetail: { code: 'RS' } }, TZ).status, 'returned');
  assert.equal(readTrack({ latestStatusDetail: { code: 'OC' } }, TZ).status, 'info_received');
  assert.equal(readTrack({}, TZ).status, 'pending');
});

test('signs in once, then asks with the token', async () => {
  const calls: { url: string; auth: string | null; body: string }[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers).get('Authorization'), body: String(init?.body ?? '') });
    if (String(url).endsWith('/oauth/token')) return json({ access_token: 'tok', expires_in: 3599 });
    return json(answer({ latestStatusDetail: { code: 'IT' }, scanEvents: [scan('IT', 'En transit', '2026-12-20T10:00:00+01:00')] }));
  }) as typeof fetch;
  const track = createFedexTracker({ apiKey: 'id', secretKey: 'secret', fetch: f });
  assert.equal((await track('123456789012', { lang: 'fr', timeZone: TZ })).status, 'in_transit');
  await track('123456789012', { lang: 'fr', timeZone: TZ });
  assert.deepEqual(calls.map((c) => c.url.replace('https://apis.fedex.com', '')), ['/oauth/token', '/track/v1/trackingnumbers', '/track/v1/trackingnumbers']);
  assert.match(calls[0].body, /grant_type=client_credentials&client_id=id&client_secret=secret/);
  assert.equal(calls[1].auth, 'Bearer tok');
  assert.match(calls[1].body, /"trackingNumber":"123456789012"/);
});

test('a withdrawn token is renewed once', async () => {
  let tokens = 0;
  let asked = 0;
  const f = (async (url: string | URL | Request) => {
    if (String(url).endsWith('/oauth/token')) return json({ access_token: `tok${++tokens}`, expires_in: 3599 });
    return ++asked === 1 ? json({ errors: [{ code: 'NOT.AUTHORIZED.ERROR' }] }, 401) : json(answer({ latestStatusDetail: { code: 'OD' } }));
  }) as typeof fetch;
  const r = await createFedexTracker({ apiKey: 'id', secretKey: 'secret', fetch: f })('123456789012', { lang: 'en', timeZone: TZ });
  assert.equal(r.status, 'out_for_delivery');
  assert.equal(tokens, 2);
});

test('errors are named', async () => {
  const kind = async (f: typeof fetch, number = '123456789012') => {
    try {
      await createFedexTracker({ apiKey: 'id', secretKey: 'secret', fetch: f })(number, { lang: 'en', timeZone: TZ });
      return 'none';
    } catch (e) {
      return e instanceof TrackError ? e.kind : 'other';
    }
  };
  const withToken = (reply: () => Response) => (async (url: string | URL | Request) => (String(url).endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 3599 }) : reply())) as typeof fetch;
  assert.equal(await kind((async () => json({ errors: [{ code: 'NOT.AUTHORIZED.ERROR' }] }, 401)) as typeof fetch), 'invalid_key');
  assert.equal(await kind(withToken(() => json(answer({ error: { code: 'TRACKING.TRACKINGNUMBER.NOTFOUND', message: 'Tracking number cannot be found.' } })))), 'not_found');
  assert.equal(await kind(withToken(() => json({}, 429))), 'quota');
  assert.equal(await kind(withToken(() => json({}, 503))), 'unavailable');
  assert.equal(await kind((async () => { throw new Error('down'); }) as typeof fetch), 'unavailable');
  assert.equal(await kind(withToken(() => json({})), 'ABC'), 'invalid_number');
});
