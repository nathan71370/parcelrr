import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectedDateIn, extractParcels, htmlToText, linksOf, merchantOf, statusIn, type Mail } from './extract.ts';

const SENT = Date.parse('2026-12-10T09:00:00Z');
const mail = (m: Partial<Mail>): Mail => ({ from: { name: 'La Boutique', address: 'commandes@laboutique.example' }, subject: '', text: '', html: '', date: SENT, ...m });

test('a Colissimo link gives the number and a clean tracking page', () => {
  const [p] = extractParcels(mail({ subject: 'Votre commande a été expédiée', html: '<p>Suivez votre colis : <a href="https://www.laposte.fr/outils/suivre-vos-envois?code=6A12345678901&amp;utm=x">Suivre</a></p>' }));
  assert.equal(p.number, '6A12345678901');
  assert.equal(p.carrier, 'colissimo');
  assert.equal(p.url, 'https://www.laposte.fr/outils/suivre-vos-envois?code=6A12345678901');
  assert.equal(p.status, 'in_transit');
  assert.equal(p.merchant, 'La Boutique');
});

test('a link hidden in a click tracker is still found', () => {
  const wrapped = `https://click.shop.example/ls/click?upn=${encodeURIComponent('https://www.chronopost.fr/tracking-no-cms/suivi-page?listeNumerosLT=XY123456789FR&langue=fr')}`;
  const [p] = extractParcels(mail({ html: `<a href="${wrapped}">Suivre mon colis</a>` }));
  assert.deepEqual([p.carrier, p.number], ['chronopost', 'XY123456789FR']);
  assert.match(p.url!, /^https:\/\/www\.chronopost\.fr\//);
});

test('a Mondial Relay link is kept as it is: its page needs the postcode', () => {
  const link = 'https://www.mondialrelay.fr/suivi-de-colis?numeroExpedition=12345678&codePostal=75001';
  const [p] = extractParcels(mail({ text: `Votre colis est en route : ${link}` }));
  assert.deepEqual([p.carrier, p.number, p.url], ['mondialrelay', '12345678', link]);
});

test('a number written in the text, with its label', () => {
  const [p] = extractParcels(mail({ subject: 'Expédition de votre commande', text: 'Bonjour,\nVotre colis a été remis à Colissimo.\nNuméro de suivi : 6A 12345 67890 1\nLivraison prévue le 12 décembre.' }));
  assert.equal(p.number, '6A12345678901');
  assert.equal(p.carrier, 'colissimo');
  assert.equal(p.expectedDate, '2026-12-12');
});

test('a labelled number of an unknown carrier is kept under "other"', () => {
  const [p] = extractParcels(mail({ text: 'Your order has shipped. Tracking number: ABC1234567890' }));
  assert.deepEqual([p.carrier, p.number, p.url], ['other', 'ABC1234567890', null]);
});

test('a UPS number needs no label in a shipping mail', () => {
  const [p] = extractParcels(mail({ subject: 'Your package is on its way', text: 'UPS 1Z999AA10123456784 will arrive tomorrow.' }));
  assert.deepEqual([p.carrier, p.number, p.expectedDate], ['ups', '1Z999AA10123456784', '2026-12-11']);
});

test('an Amazon mail is followed by its order number', () => {
  const link = 'https://www.amazon.fr/gp/your-account/ship-track?ie=UTF8&orderId=402-1234567-7654321&shipmentId=X';
  const [p] = extractParcels(mail({ from: { name: 'Amazon.fr', address: 'confirmation-commande@amazon.fr' }, subject: 'Arrivée prévue aujourd’hui', html: `<a href="${link}">Suivre</a>` }));
  assert.deepEqual([p.carrier, p.number, p.merchant, p.url], ['amazon', '402-1234567-7654321', 'Amazon', link]);
  assert.equal(p.status, null);
});

test('a newsletter gives nothing', () => {
  assert.deepEqual(extractParcels(mail({ subject: 'Nos offres de Noël', html: '<a href="https://www.laposte.fr/boutique">La boutique</a> Livraison offerte dès 30 €. Référence 2026120012345.' })), []);
});

test('what the mail says about the parcel', () => {
  assert.equal(statusIn('Votre colis a été livré', ''), 'delivered');
  assert.equal(statusIn('Votre colis sera livré demain', ''), null);
  assert.equal(statusIn('Votre colis est disponible en point relais', ''), 'pickup');
  assert.equal(statusIn('Your package is out for delivery', ''), 'out_for_delivery');
  assert.equal(statusIn('Votre commande', 'Bonne nouvelle, elle est en cours de livraison.'), 'out_for_delivery');
  assert.equal(statusIn('Le colis n’a pas pu être livré', ''), 'problem');
});

test('the delivery day a mail announces', () => {
  const sent = '2026-12-10';
  assert.equal(expectedDateIn('Livraison prévue le vendredi 12 décembre', sent), '2026-12-12');
  assert.equal(expectedDateIn('Livraison estimée : 3 janvier', sent), '2027-01-03');
  assert.equal(expectedDateIn('Estimated delivery: December 14, 2026', sent), '2026-12-14');
  assert.equal(expectedDateIn('Livraison prévue le 15/12/2026', sent), '2026-12-15');
  assert.equal(expectedDateIn('Votre colis arrive aujourd’hui', sent), sent);
  assert.equal(expectedDateIn('Arriving tomorrow by 9pm', sent), '2026-12-11');
  assert.equal(expectedDateIn('Facture du 2 mars 2024', sent), null);
});

test('the merchant is the sender, unless the sender is a carrier', () => {
  assert.equal(merchantOf({ name: 'Colissimo', address: 'noreply@colissimo.fr' }), null);
  assert.equal(merchantOf({ name: 'Commandes Fnac.com', address: 'no-reply@fnac.com' }), 'Fnac');
  assert.equal(merchantOf({ name: '', address: 'noreply@vinted.fr' }), 'Vinted');
});

test('HTML is read as a person reads it', () => {
  assert.equal(htmlToText('<style>p{}</style><p>Num&eacute;ro&nbsp;: <b>12</b></p><p>Suite</p>'), 'Numéro : 12\nSuite');
  assert.deepEqual(linksOf({ text: 'voir https://a.example/x.', html: '<a href="https://b.example/?a=1&amp;b=2">b</a>' }).sort(), ['https://a.example/x', 'https://b.example/?a=1&b=2']);
});
