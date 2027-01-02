import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DAY, HOUR, rig, T0 } from './apptest.ts';
import { TrackError, type TrackResult, type Tracker } from './carriers/index.ts';
import type { Mail } from './extract.ts';
import { handleMail } from './mail.ts';

const mail = (m: Partial<Mail>): Mail => ({ from: { name: 'La Boutique', address: 'commandes@laboutique.example' }, subject: '', text: '', html: '', date: T0, ...m });
const shipped = mail({ subject: 'Votre commande a été expédiée', text: 'Suivi : https://www.laposte.fr/outils/suivre-vos-envois?code=6A12345678901\nLivraison prévue le 12 décembre.' });
const unknownCarrier = (subject: string, date = T0) => mail({ subject, text: 'Numéro de suivi : ZZ99887766554', date });

/** A carrier whose answers the test scripts. */
function scripted(): { tracker: Tracker; next: (r: TrackResult | TrackError) => void; asked: string[] } {
  let answer: TrackResult | TrackError = new TrackError('not_found');
  const asked: string[] = [];
  return {
    asked,
    next: (r) => { answer = r; },
    tracker: async (number) => {
      asked.push(number);
      if (answer instanceof TrackError) throw answer;
      return answer;
    },
  };
}

test('a shipping mail creates the parcel and one notification', async () => {
  const r = rig();
  assert.deepEqual(await handleMail(r.ctx, shipped), { created: 1, updated: 0 });
  const { parcels } = (await r.get('/api/state')).body;
  assert.equal(parcels.length, 1);
  assert.deepEqual([parcels[0].number, parcels[0].carrier, parcels[0].merchant, parcels[0].status, parcels[0].expectedDate, parcels[0].source], ['6A12345678901', 'colissimo', 'La Boutique', 'in_transit', '2026-12-12', 'mail']);
  assert.equal(parcels[0].live, false);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].kind, 'new');
  assert.match(r.sent[0].title, /Nouveau colis suivi · La Boutique/);
  assert.match(r.sent[0].message, /Livraison prévue le samedi 12 décembre/);
});

test('later mails move the parcel forward, never back, and notify', async () => {
  const r = rig();
  await handleMail(r.ctx, unknownCarrier('Votre commande a été expédiée'));
  await handleMail(r.ctx, unknownCarrier('Votre colis est en cours de livraison', T0 + DAY));
  await handleMail(r.ctx, unknownCarrier('Rappel : votre commande a été expédiée', T0 + DAY + HOUR));
  let p = (await r.get('/api/state')).body.parcels[0];
  assert.equal(p.status, 'out_for_delivery');
  await handleMail(r.ctx, unknownCarrier('Votre colis a été livré', T0 + 2 * DAY));
  p = (await r.get('/api/state')).body.parcels[0];
  assert.deepEqual([p.status, p.deliveredDate], ['delivered', '2026-12-12']);
  assert.deepEqual(r.sent.map((n) => n.kind), ['new', 'out_for_delivery', 'delivered']);
  const { events } = (await r.get(`/api/parcels/${p.id}`)).body;
  assert.equal(events.length, 4);
  assert.equal(events[0].text, 'Mail : Votre colis a été livré');
});

test('an old mailbox is replayed in silence', async () => {
  const r = rig();
  await handleMail(r.ctx, shipped, { silent: true });
  assert.equal(r.sent.length, 0);
  assert.equal((await r.get('/api/state')).body.parcels.length, 1);
});

test('the carrier is asked as soon as the parcel is found, and its word wins over mails', async () => {
  const c = scripted();
  const r = rig({ trackers: { laposte: c.tracker } });
  c.next({ status: 'in_transit', events: [{ at: T0 - HOUR, text: 'Pris en charge', status: 'in_transit' }], expectedDate: '2026-12-11', carrier: 'colissimo' });
  await handleMail(r.ctx, shipped);
  let p = (await r.get('/api/state')).body.parcels[0];
  assert.deepEqual([p.live, p.status, p.expectedDate, p.lastEvent], [true, 'in_transit', '2026-12-11', 'Pris en charge']);
  assert.deepEqual(r.sent.map((n) => n.kind), ['new']);
  // A mail that says "delivered" does not overrule a carrier that answers.
  await handleMail(r.ctx, mail({ subject: 'Votre colis a été livré', text: 'Numéro de suivi : 6A12345678901', date: T0 + HOUR }));
  assert.equal((await r.get('/api/state')).body.parcels[0].status, 'in_transit');

  r.advance(DAY);
  c.next({ status: 'out_for_delivery', events: [{ at: T0 - HOUR, text: 'Pris en charge', status: 'in_transit' }, { at: T0 + 22 * HOUR, text: 'En cours de livraison', status: 'out_for_delivery' }], expectedDate: '2026-12-11' });
  await r.refresh();
  p = (await r.get('/api/state')).body.parcels[0];
  assert.equal(p.status, 'out_for_delivery');
  assert.equal(r.sent.at(-1)!.kind, 'out_for_delivery');
  assert.match(r.sent.at(-1)!.title, /La Boutique · En cours de livraison/);
  assert.match(r.sent.at(-1)!.message, /Livraison prévue aujourd’hui/);
  const today = (await r.get('/api/today')).body;
  assert.deepEqual([today.today, today.arriving.length, today.pickup.length], ['2026-12-11', 1, 0]);

  c.next({ status: 'delivered', events: [{ at: T0 + 26 * HOUR, text: 'Livré', status: 'delivered' }], deliveredDate: '2026-12-11' });
  await r.refresh();
  const sentBefore = r.sent.length;
  await r.refresh();
  assert.equal(r.sent.length, sentBefore, 'a delivered parcel is not asked about again');
  assert.equal((await r.get('/api/today')).body.arriving.length, 0);
  assert.equal((await r.get(`/api/parcels/${p.id}`)).body.events.filter((e: { source: string }) => e.source === 'carrier').length, 3);
});

test('a carrier that does not know the number yet leaves the parcel as the mail described it', async () => {
  const c = scripted();
  const r = rig({ trackers: { laposte: c.tracker } });
  await handleMail(r.ctx, shipped);
  const p = (await r.get('/api/state')).body.parcels[0];
  assert.deepEqual([p.status, p.checkError], ['in_transit', 'not_found']);
  // Until the carrier answers, mails still count.
  await handleMail(r.ctx, mail({ subject: 'Votre colis est en cours de livraison', text: 'Numéro de suivi : 6A12345678901', date: T0 + HOUR }));
  assert.equal((await r.get('/api/state')).body.parcels[0].status, 'out_for_delivery');
});

test('notification choices are kept and obeyed', async () => {
  const r = rig();
  assert.equal((await r.patch('/api/settings', { notify: { new: false, in_transit: true, nonsense: true } })).status, 200);
  const { notify } = (await r.get('/api/state')).body;
  assert.deepEqual([notify.new, notify.in_transit, notify.delivered], [false, true, true]);
  await handleMail(r.ctx, shipped);
  assert.equal(r.sent.length, 0);
  assert.equal((await r.post('/api/notify/test')).status, 200);
  assert.equal(r.sent[0].kind, 'test');
});

test('adding, changing and removing a parcel by hand', async () => {
  const r = rig();
  assert.equal((await r.post('/api/parcels', {})).body.message, 'Donne un numéro de suivi ou un lien de suivi.');
  assert.equal((await r.post('/api/parcels', { number: 'abc' })).status, 400);
  const made = await r.post('/api/parcels', { number: '1z 999 aa1 01 2345 6784', title: 'Chaussures' });
  assert.equal(made.status, 201);
  assert.deepEqual([made.body.number, made.body.carrier, made.body.url, made.body.status, made.body.source], ['1Z999AA10123456784', 'ups', 'https://www.ups.com/track?tracknum=1Z999AA10123456784', 'pending', 'manual']);
  assert.match((await r.post('/api/parcels', { number: '1Z999AA10123456784' })).body.message, /déjà suivi \(Chaussures\)/);
  const byLink = await r.post('/api/parcels', { url: 'https://www.mondialrelay.fr/suivi-de-colis?numeroExpedition=12345678&codePostal=75001' });
  assert.deepEqual([byLink.body.carrier, byLink.body.number], ['mondialrelay', '12345678']);
  assert.equal((await r.get('/api/parcels?number=1z999aa10123456784')).body.parcels.length, 1);

  const id = made.body.id;
  assert.equal((await r.patch(`/api/parcels/${id}`, { expectedDate: 'demain' })).status, 400);
  const dated = await r.patch(`/api/parcels/${id}`, { expectedDate: '2026-12-10', title: '' });
  assert.deepEqual([dated.body.expectedDate, dated.body.title], ['2026-12-10', null]);
  assert.equal((await r.get('/api/today')).body.arriving.length, 1);
  const done = await r.patch(`/api/parcels/${id}`, { delivered: true });
  assert.deepEqual([done.body.status, done.body.deliveredDate], ['delivered', '2026-12-10']);
  assert.equal(r.sent.length, 0, 'what the owner does by hand is not notified back to them');
  assert.equal((await r.patch(`/api/parcels/${id}`, { archived: true })).body.archived, true);
  assert.equal((await r.del(`/api/parcels/${id}`)).status, 200);
  assert.equal((await r.get(`/api/parcels/${id}`)).status, 404);
});

test('delivered parcels are archived after a while', async () => {
  const r = rig({ keepDays: 14 });
  await handleMail(r.ctx, unknownCarrier('Votre colis a été livré'), { silent: true });
  r.advance(13 * DAY);
  await r.refresh();
  assert.equal((await r.get('/api/state')).body.parcels[0].archived, false);
  r.advance(2 * DAY);
  await r.refresh();
  assert.equal((await r.get('/api/state')).body.parcels[0].archived, true);
});

test('another site cannot write here', async () => {
  const r = rig();
  assert.equal((await r.post('/api/parcels', { number: '1Z999AA10123456784' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await r.get('/api/nothing')).status, 404);
  assert.equal((await r.get('/api/health')).body.ok, true);
});

test('a delivery code found in a later mail is kept and announced, even when a carrier follows the parcel', async () => {
  const c = scripted();
  const r = rig({ trackers: { laposte: c.tracker } });
  c.next({ status: 'out_for_delivery', events: [{ at: T0 - HOUR, text: 'En cours de livraison', status: 'out_for_delivery' }], carrier: 'colissimo' });
  await handleMail(r.ctx, shipped);
  assert.deepEqual(r.sent.map((n) => n.kind), ['out_for_delivery']);
  const withCode = mail({ subject: "Votre livraison est prévue aujourd'hui !", text: 'Votre colis n°6A12345678901 sera livré ce jour.\nPrésentez le code confidentiel suivant à votre livreur.\nCODE : 323128', date: T0 + HOUR });
  await handleMail(r.ctx, withCode);
  let p = (await r.get('/api/state')).body.parcels[0];
  assert.equal(p.code, '323128');
  assert.deepEqual(r.sent.map((n) => n.kind), ['out_for_delivery', 'out_for_delivery']);
  assert.match(r.sent[1].message, /323128/);
  // The same mail read again says nothing new.
  await handleMail(r.ctx, { ...withCode, date: T0 + 2 * HOUR });
  assert.equal(r.sent.length, 2);
  // Once delivered, the code is no longer told.
  c.next({ status: 'delivered', events: [{ at: T0 + 3 * HOUR, text: 'Livré', status: 'delivered' }], carrier: 'colissimo' });
  await r.post('/api/refresh');
  p = (await r.get('/api/state')).body.parcels[0];
  assert.equal(p.status, 'delivered');
  assert.doesNotMatch(r.sent.at(-1)!.message, /323128/);
});

test('a GLS parcel is asked live once a mail gave its link, and its time window is announced once', async () => {
  const s = scripted();
  const refs: (string | null | undefined)[] = [];
  const r = rig({ trackers: { gls: async (number, opts) => { refs.push(opts.ref); return s.tracker(number, opts); } } });
  const ref = 'abcDEF123456abcDEF123456abcDEF123456abcDEF123456';
  const gls = { name: 'GLS France', address: 'no_reply@gls-france.example' };
  // A shop's mail gives the number but no GLS link: nobody can be asked yet.
  await handleMail(r.ctx, mail({ subject: 'Votre commande est en route', text: 'Votre commande est entre les mains de GLS. Numéro de suivi : 00ABCD1E' }));
  let [p] = (await r.get('/api/state')).body.parcels;
  assert.deepEqual([p.carrier, p.live, p.slot, refs.length], ['gls', false, null, 0]);
  // GLS's own mail brings the link.
  r.advance(HOUR);
  await handleMail(r.ctx, mail({ from: gls, subject: 'Votre colis arrive bientôt', date: T0 + HOUR, html: `<div>Numéro de colis</div><div>00ABCD1E</div><a href="https://moncolis.gls-france.com/fr/${ref}?TEMPLATE=X">Suivre mon colis</a>` }));
  [p] = (await r.get('/api/state')).body.parcels;
  assert.equal(p.live, true);
  assert.equal(JSON.stringify(p).includes(ref), false);
  r.sent.length = 0;
  const from = T0 + 3 * HOUR;
  const out = { status: 'out_for_delivery' as const, events: [{ at: T0 + 2 * HOUR, text: 'En cours de livraison', status: 'out_for_delivery' as const }] };
  // On the round, no window yet: the usual notification.
  s.next({ ...out, slot: null });
  await r.refresh();
  assert.deepEqual([refs.at(-1), r.sent.map((n) => n.kind)], [ref, ['out_for_delivery']]);
  // The window appears: one notification of its own.
  s.next({ ...out, slot: { from, to: from + 2 * HOUR } });
  await r.refresh();
  [p] = (await r.get('/api/state')).body.parcels;
  assert.deepEqual(p.slot, { from, to: from + 2 * HOUR });
  assert.deepEqual(r.sent.map((n) => n.kind), ['out_for_delivery', 'slot']);
  assert.match(r.sent[1].title, /Créneau de livraison/);
  assert.match(r.sent[1].message, /Livraison entre 13:00 et 15:00/);
  // It moves by a few minutes, or the planner does not answer: nothing more. It moves by an hour: said again.
  s.next({ ...out, slot: { from: from + 10 * 60_000, to: from + 2 * HOUR } });
  await r.refresh();
  s.next(out);
  await r.refresh();
  assert.equal(r.sent.length, 2);
  assert.notEqual((await r.get('/api/state')).body.parcels[0].slot, null);
  s.next({ ...out, slot: { from: from + HOUR, to: from + 3 * HOUR } });
  await r.refresh();
  assert.deepEqual(r.sent.map((n) => n.kind), ['out_for_delivery', 'slot', 'slot']);
  // Delivered: the window is gone.
  s.next({ status: 'delivered', events: [{ at: T0 + 5 * HOUR, text: 'Colis livré', status: 'delivered' }], slot: undefined });
  await r.refresh();
  [p] = (await r.get('/api/state')).body.parcels;
  assert.deepEqual([p.status, p.slot, r.sent.at(-1)?.kind], ['delivered', null, 'delivered']);
});

test('a parcel that goes out with its window already known says both in one notification', async () => {
  const s = scripted();
  const r = rig({ trackers: { gls: s.tracker } });
  s.next({ status: 'in_transit', events: [{ at: T0, text: 'Colis en transit', status: 'in_transit' }] });
  await handleMail(r.ctx, mail({ from: { name: 'GLS France', address: 'no_reply@gls-france.example' }, subject: 'Votre colis arrive bientôt', html: '<div>Numéro de colis</div><div>00ABCD1E</div><a href="https://moncolis.gls-france.com/fr/abcDEF123456abcDEF123456abcDEF123456abcDEF123456">Suivre mon colis</a>' }));
  r.sent.length = 0;
  s.next({ status: 'out_for_delivery', events: [{ at: T0 + HOUR, text: 'En cours de livraison', status: 'out_for_delivery' }], slot: { from: T0 + 2 * HOUR, to: T0 + 4 * HOUR } });
  await r.refresh();
  assert.deepEqual(r.sent.map((n) => n.kind), ['out_for_delivery']);
  assert.match(r.sent[0].message, /Livraison entre 12:00 et 14:00/);
});

// Amazon follows an order by its order number; another carrier's mails only know their own number.
const ORDER = '123-1234567-1234567';
const amazon = (subject: string, date: number, order = ORDER) => mail({
  from: { name: 'Amazon.fr', address: 'confirmation-commande@amazon.example' }, subject, date,
  text: `N° de commande\n${order}\n\nSuivez le colis\nhttps://www.amazon.fr/progress-tracker/package?_encoding=UTF8&orderId=${order}&packageIndex=0&shipmentId=AbCdEf123`,
});
const viaSeller = (subject: string, date: number, number = 'XX123456789FR') => mail({
  from: { name: 'no-reply', address: 'no-reply@amazon.example' }, subject: `[IMPORTANT]${subject} ${number}`, date,
  text: `Vous avez reçu un message de la part du vendeur Amazon — La Boutique\n\nBonjour, Votre colis ${number} est en chemin. ( https://www.chronopost.fr/tracking-no-cms/suivi-page?listeNumerosLT=${number}&langue=fr_FR )`,
});
const stateOf = async (r: ReturnType<typeof rig>) => (await r.get('/api/state')).body.parcels as { id: number; number: string; carrier: string; status: string; url: string }[];

test('an Amazon order another carrier delivers is one parcel: the carrier wrote before Amazon said shipped', async () => {
  const r = rig();
  await handleMail(r.ctx, amazon('Commandé : « Un article... »', T0));
  await handleMail(r.ctx, viaSeller('Votre colis  est en chemin', T0 + 2 * DAY));
  assert.equal((await stateOf(r)).length, 2);
  await handleMail(r.ctx, amazon('Expédié : "Un article..."', T0 + 2 * DAY + HOUR));
  const parcels = await stateOf(r);
  assert.deepEqual(parcels.map((p) => [p.number, p.carrier, p.status]), [['XX123456789FR', 'chronopost', 'in_transit']]);
  const { events } = (await r.get(`/api/parcels/${parcels[0].id}`)).body;
  assert.deepEqual(events.map((e: { text: string }) => e.text).sort(), ['Mail : Commandé : « Un article... »', 'Mail : Expédié : "Un article..."', 'Mail : [IMPORTANT]Votre colis  est en chemin XX123456789FR'].sort());
});

test('the carrier writing after Amazon said shipped joins the order without a "new parcel" notification', async () => {
  const r = rig();
  await handleMail(r.ctx, amazon('Expédié : "Un article..."', T0));
  await handleMail(r.ctx, viaSeller('Votre colis  est en chemin', T0 + HOUR));
  assert.deepEqual((await stateOf(r)).map((p) => p.number), ['XX123456789FR']);
  assert.deepEqual(r.sent.map((n) => n.kind), ['new']);
});

test('Amazon\'s later mails find the joined parcel by its order number', async () => {
  const r = rig();
  await handleMail(r.ctx, amazon('Expédié : "Un article..."', T0));
  await handleMail(r.ctx, viaSeller('Votre colis  est en chemin', T0 + HOUR));
  await handleMail(r.ctx, amazon('Livré : « Un article... »', T0 + DAY));
  const parcels = await stateOf(r);
  assert.deepEqual(parcels.map((p) => [p.number, p.status]), [['XX123456789FR', 'delivered']]);
  assert.match(parcels[0].url, /chronopost/);
  assert.equal((await r.get(`/api/parcels?number=${ORDER}`)).body.parcels[0].number, 'XX123456789FR');
});

test('an order is not joined when there is no telling which, or when the mails are far apart', async () => {
  let r = rig();
  await handleMail(r.ctx, amazon('Expédié : "Un article..."', T0));
  await handleMail(r.ctx, amazon('Expédié : "Un autre..."', T0 + HOUR, '123-7654321-7654321'));
  await handleMail(r.ctx, viaSeller('Votre colis  est en chemin', T0 + 2 * HOUR));
  assert.equal((await stateOf(r)).length, 3);
  r = rig();
  await handleMail(r.ctx, amazon('Expédié : "Un article..."', T0));
  await handleMail(r.ctx, viaSeller('Votre colis  est en chemin', T0 + DAY));
  assert.equal((await stateOf(r)).length, 2);
});

test('an order Amazon delivers itself is left alone', async () => {
  const r = rig();
  await handleMail(r.ctx, amazon('Expédié : "Un article..."', T0));
  await handleMail(r.ctx, amazon('En cours de livraison : « Un article... »', T0 + HOUR));
  await handleMail(r.ctx, viaSeller('Votre colis  est en chemin', T0 + 2 * HOUR));
  assert.equal((await stateOf(r)).length, 2);
});

test('two Amazon orders sent in one package become one parcel when the mail of the package names both', async () => {
  const r = rig();
  const OTHER_ORDER = '123-7654321-7654321';
  await handleMail(r.ctx, amazon('Expédié : "Un article..."', T0));
  await handleMail(r.ctx, amazon('Expédié : "Un autre..."', T0 + HOUR, OTHER_ORDER));
  assert.equal((await stateOf(r)).length, 2);
  const both = amazon('En cours de livraison : « Un article... » et 1 article en plus', T0 + DAY);
  await handleMail(r.ctx, { ...both, text: both.text.replace(`N° de commande\n${ORDER}`, `N° de commande\n${OTHER_ORDER}`) });
  let parcels = await stateOf(r);
  assert.deepEqual(parcels.map((p) => [p.number, p.status]), [[ORDER, 'out_for_delivery']]);
  assert.equal((await r.get(`/api/parcels/${parcels[0].id}`)).body.events.length, 3);
  // A later mail about the other order alone is still this parcel.
  await handleMail(r.ctx, amazon('Livré : « Un autre... »', T0 + DAY + HOUR, OTHER_ORDER));
  parcels = await stateOf(r);
  assert.deepEqual(parcels.map((p) => [p.number, p.status]), [[ORDER, 'delivered']]);
});

test('a parcel the owner sends is not followed, nor are the mails that follow about it', async () => {
  const r = rig();
  const carrier = { name: 'Mondial Relay', address: 'noreply@mondialrelay.example' };
  assert.deepEqual(await handleMail(r.ctx, mail({ from: carrier, subject: 'Votre colis est entre de bonnes mains', text: 'Votre colis n° 12345678 déposé a été pris en charge. Cet email fait office de preuve de dépôt.' })), { created: 0, updated: 0 });
  assert.deepEqual(await handleMail(r.ctx, mail({ from: carrier, subject: 'Votre colis 12345678 est disponible', text: 'Le colis n° 12345678 est disponible en point relais.', date: T0 + DAY })), { created: 0, updated: 0 });
  assert.equal((await r.get('/api/state')).body.parcels.length, 0);
  assert.equal(r.sent.length, 0);
});

test('the home address set for the instance reaches the client, and is absent without one', async () => {
  assert.equal((await rig().get('/api/state')).body.homeHref, undefined);
  assert.equal((await rig({ homeHref: 'https://start.example.com' }).get('/api/state')).body.homeHref, 'https://start.example.com');
});
