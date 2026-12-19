import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rig, T0 } from './apptest.ts';
import { announcesShipment, llmNeeded, llmWhenOf } from './decide.ts';
import { extractParcels, shopIn, type Found, type Mail } from './extract.ts';
import { ignorePhrases } from './ignore.ts';
import { handleMail, type Enricher } from './mail.ts';

const mail = (subject: string, text: string, from = { name: 'Maboutique', address: 'commandes@maboutique.example' }): Mail => ({ from, subject, text, html: '', date: T0 });
const CARRIER = { name: 'Colissimo', address: 'noreply@notif-colissimo.example' };
/** An LLM that records what it is asked and answers nothing new. */
const spy = () => {
  const asked: string[] = [];
  const enrich: Enricher = async (m, found) => { asked.push(m.subject); return found; };
  return { asked, enrich };
};
const none = () => false;

test('LLM_WHEN reads "always"; anything else means only when needed', () => {
  assert.deepEqual([llmWhenOf('always'), llmWhenOf(' Always '), llmWhenOf(undefined), llmWhenOf('never')], ['always', 'always', 'needed', 'needed']);
});

test('a carrier mail the rules read in full is not sent to the LLM', async () => {
  const { asked, enrich } = spy();
  const lines: string[] = [];
  const r = rig({ log: (m) => lines.push(m) });
  const m = mail('Votre colis arrive !', 'N° du colis 6A12345678901\nVotre colis Maboutique est en transit. Il sera livré lundi 14 décembre.', CARRIER);
  assert.deepEqual(await handleMail(r.ctx, m, { enrich }), { created: 1, updated: 0 });
  assert.deepEqual(asked, []);
  const [p] = (await r.get('/api/state')).body.parcels;
  assert.deepEqual([p.number, p.carrier, p.merchant, p.status], ['6A12345678901', 'colissimo', 'Maboutique', 'in_transit']);
  assert.equal(lines.filter((l) => l.includes('read by the rules')).length, 1);
});

test('an Amazon-style mail is settled by the rules: order number, shop and status', async () => {
  const { asked, enrich } = spy();
  const r = rig();
  const amazon = { name: 'Amazon.fr', address: 'confirmation-commande@amazon.example' };
  const link = 'https://www.amazon.fr/gp/your-account/ship-track?ie=UTF8&orderId=403-1234567-7654321';
  assert.deepEqual(await handleMail(r.ctx, mail('Expédié : "Lampe de bureau..."', `Votre colis a été expédié.\nSuivre votre colis : ${link}`, amazon), { enrich }), { created: 1, updated: 0 });
  assert.deepEqual(await handleMail(r.ctx, mail('Livré : « Lampe de bureau... »', `Votre colis a été livré.\n${link}`, amazon), { enrich }), { created: 0, updated: 1 });
  assert.deepEqual(asked, []);
  const [p] = (await r.get('/api/state')).body.parcels;
  assert.deepEqual([p.number, p.carrier, p.merchant, p.status], ['403-1234567-7654321', 'amazon', 'Amazon', 'delivered']);
});

test('an unknown shop that announces a shipment without a readable number falls back to the LLM', async () => {
  const lines: string[] = [];
  const asked: string[] = [];
  // The LLM finds the number written in the shop's own way.
  const enrich: Enricher = async (m, found) => {
    asked.push(m.subject);
    return [...found, { number: 'ZZ77777777777', carrier: 'other', url: null, merchant: 'Maboutique', status: 'in_transit', expectedDate: null, code: null, pickupPoint: null }];
  };
  const r = rig({ log: (m) => lines.push(m) });
  assert.deepEqual(await handleMail(r.ctx, mail('Votre commande a été expédiée', 'Bonne nouvelle ! Référence transporteur ZZ 7777 7777 777.'), { enrich }), { created: 1, updated: 0 });
  assert.deepEqual(asked, ['Votre commande a été expédiée']);
  assert.equal(lines.some((l) => l.includes('read by the LLM (no tracking number found)')), true);
  // An order confirmation, an invoice or a newsletter that only mentions delivery is not worth a call.
  assert.deepEqual(await handleMail(r.ctx, mail('Merci pour votre commande', 'Votre commande n° 12345 est confirmée. Livraison sous 3 jours.'), { enrich }), { created: 0, updated: 0 });
  assert.deepEqual(await handleMail(r.ctx, mail('Votre facture est disponible', 'Facture de votre commande. Suivi de livraison dans votre compte.'), { enrich }), { created: 0, updated: 0 });
  assert.equal(asked.length, 1);
});

test('the reasons to ask the LLM: unknown carrier, no status, shop not named on a new parcel', () => {
  const found = (over: Partial<Found>): Found[] => [{ number: 'ZZ11111111111', carrier: 'colissimo', url: null, merchant: 'Maboutique', status: 'in_transit', expectedDate: null, code: null, pickupPoint: null, ...over }];
  const m = mail('Votre colis', 'Votre colis est en route.');
  assert.equal(llmNeeded(m, found({}), none), null);
  assert.equal(llmNeeded(m, found({ carrier: 'other' }), none), 'carrier not recognised');
  assert.equal(llmNeeded(m, found({ status: null }), none), 'no status found');
  // The carrier itself is asked about this parcel: the mail's silence does not matter.
  assert.equal(llmNeeded(m, found({ status: null }), none, 'needed', () => true), null);
  assert.equal(llmNeeded(m, found({ merchant: null }), none), 'shop not named');
  // A follow-up about a parcel already in the list has nothing to learn about the shop.
  assert.equal(llmNeeded(m, found({ merchant: null }), () => true), null);
  assert.equal(llmNeeded(m, found({}), none, 'always'), 'asked for every mail');
  assert.equal(llmNeeded(mail('Merci pour votre commande', 'Livraison sous 3 jours.'), [], none, 'always'), 'asked for every mail');
  assert.equal(llmNeeded(mail('Bonjour', 'Rendez-vous mardi.'), [], none, 'always'), null);
});

test('what announces a shipment, and what only looks like one', () => {
  assert.equal(announcesShipment(mail('Your order has shipped', 'It is on its way.')), true);
  assert.equal(announcesShipment(mail('Votre colis est disponible en point relais', 'Venez le retirer.')), true);
  assert.equal(announcesShipment(mail('Confirmation de votre commande', 'Livraison estimée sous 5 jours.')), false);
  assert.equal(announcesShipment(mail('Reçu pour votre paiement', 'Votre commande a été expédiée.')), false);
  // A carrier writing about an account says nothing of a parcel.
  assert.equal(announcesShipment(mail('Bienvenue', 'Créez votre espace pour gérer vos livraisons.', CARRIER)), false);
  assert.equal(announcesShipment(mail('Information', 'Votre envoi a été livré ce matin.', CARRIER)), true);
  // "expéditeur" is not "expédié".
  assert.equal(announcesShipment(mail('Test expéditeur', 'Bonjour, ceci concerne une livraison.')), false);
});

test('a carrier mail names the shop in its words', () => {
  assert.equal(shopIn('Votre colis Maboutique est en transit.'), 'Maboutique');
  assert.equal(shopIn('Votre colis ZZ12345678901 expédié par MABOUTIQUE est en chemin'), 'MABOUTIQUE');
  assert.equal(shopIn('Un colis de la part de Chez Camille.'), 'Chez Camille');
  assert.equal(shopIn('Your shipment with waybill number 1234567890 from MABOUTIQUE has been delivered'), 'MABOUTIQUE');
  assert.equal(shopIn('Votre envoi avec le bordereau N° 1234567890 de MABOUTIQUE a été livré le 3 mars.'), 'MABOUTIQUE');
  // Not a name: a number, or the rest of the sentence.
  assert.equal(shopIn('Votre colis 6A12345678901 est en transit.'), null);
  assert.equal(shopIn('Votre colis est en transit. Il sera livré demain.'), null);
  const [p] = extractParcels(mail('Votre colis arrive !', 'N° du colis 6A12345678901\nVotre colis Maboutique a été livré.', CARRIER));
  assert.equal(p.merchant, 'Maboutique');
});

test('the phrases to ignore apply before the rules and before the LLM', async () => {
  const { asked, enrich } = spy();
  const r = rig({ ignoreText: ignorePhrases('Villeneuve sur Lot') });
  // Settled by the rules otherwise…
  assert.deepEqual(await handleMail(r.ctx, mail('Votre colis arrive !', 'N° du colis 6A12345678901\nVotre colis Maboutique est en transit.\nLivraison à : Camille - Villeneuve-sur-Lot', CARRIER), { enrich }), { created: 0, updated: 0 });
  // …and sent to the LLM otherwise.
  assert.deepEqual(await handleMail(r.ctx, mail('Votre commande a été expédiée', 'Référence ZZ 7777 7777 777.\nLivraison à : Camille - Villeneuve sur Lot'), { enrich }), { created: 0, updated: 0 });
  assert.deepEqual(asked, []);
  assert.equal((await r.get('/api/state')).body.parcels.length, 0);
});

test('LLM_WHEN=always sends every mail that looks like a shipment, as before', async () => {
  const { asked, enrich } = spy();
  const r = rig({ llmWhen: 'always' });
  await handleMail(r.ctx, mail('Votre colis arrive !', 'N° du colis 6A12345678901\nVotre colis Maboutique est en transit.', CARRIER), { enrich });
  await handleMail(r.ctx, mail('Merci pour votre commande', 'Livraison sous 3 jours.'), { enrich });
  assert.equal(asked.length, 2);
});
