import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codeIn, expectedDateIn, extractParcels, htmlToText, linksOf, merchantOf, statusIn, trackingAnchors, type Mail } from './extract.ts';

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
  const link = 'https://www.amazon.fr/progress-tracker/package?_encoding=UTF8&orderId=402-1234567-7654321&packageIndex=0&shipmentId=X';
  const [p] = extractParcels(mail({ from: { name: 'Amazon.fr', address: 'confirmation-commande@amazon.fr' }, subject: 'Arrivée prévue aujourd’hui', html: `<a href="${link}">Suivre</a>` }));
  assert.deepEqual([p.carrier, p.number, p.merchant, p.url], ['amazon', '402-1234567-7654321', 'Amazon', link]);
  assert.deepEqual([p.status, p.expectedDate], ['out_for_delivery', '2026-12-10']);
});

// Amazon draws the four steps of an order in every mail, and wraps its links in a redirect.
const amazonMail = (subject: string, first: string, inner: string): Mail => {
  const wrapped = `https://www.amazon.fr/gp/r.html?C=ABC&T=C&U=${encodeURIComponent(inner)}&H=XYZ&ref_=pe_1`;
  const text = `Vos commandes\n\n${first}\nVotre contrat n’est pas conclu tant que les articles n’ont pas été expédiés.\nCommandé\n\nExpédié\n\nEn cours de livraison\n\nLivré\n\n\nArrive le 22 décembre\n\nN° de commande\n402-1234567-7654321\n`;
  return mail({ from: { name: 'Amazon.fr', address: 'confirmation-commande@amazon.fr' }, subject, text, html: `<p>${text.replace(/\n/g, '</p><p>')}</p><a href="${wrapped}">Suivez le colis</a>` });
};

test('the steps Amazon draws in an order confirmation do not say the parcel is out for delivery', () => {
  const inner = 'https://www.amazon.fr/your-orders/order-details?orderID=402-1234567-7654321&ref_=p_btn';
  const [p] = extractParcels(amazonMail('Commandé : « Lampe de bureau... »', 'Merci pour votre commande.', inner));
  assert.deepEqual([p.number, p.status, p.expectedDate], ['402-1234567-7654321', 'info_received', '2026-12-22']);
  assert.equal(p.url, inner);
});

test('an Amazon link behind its redirect keeps the page Amazon meant, with the shipment', () => {
  const inner = 'https://www.amazon.fr/progress-tracker/package?_encoding=UTF8&orderId=402-1234567-7654321&packageIndex=0&shipmentId=TcXl&vt=NOTIFICATIONS&ref_=p_btn';
  const [p] = extractParcels(amazonMail('Expédié : "Lampe de bureau..."', 'Votre colis a été expédié.', inner));
  assert.deepEqual([p.status, p.url], ['in_transit', inner]);
});

test('an Amazon order number alone opens the order page', () => {
  const [p] = extractParcels(mail({ from: { name: 'Amazon.fr', address: 'x@amazon.fr' }, subject: 'Votre commande a été expédiée', text: 'N° de commande 402-1234567-7654321. Numéro de suivi : 402-1234567-7654321' }));
  assert.equal(p.url, 'https://www.amazon.fr/your-orders/order-details?orderID=402-1234567-7654321');
});

test('a list of steps is not a status, a sentence is', () => {
  assert.equal(statusIn('', 'Ordered\nShipped\nOut for delivery\nDelivered\nArriving Tuesday'), null);
  assert.equal(statusIn('', 'Commandé\nExpédié\nEn cours de livraison\nLivré\nVotre colis a été livré !'), 'delivered');
  assert.equal(statusIn('', 'Bonne nouvelle\nEn cours de livraison\nVotre livreur arrive'), 'out_for_delivery');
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

// The shapes below come from real mails (GLS, DHL Express, a shop's Narvar page), with made-up numbers.
test('a short GLS number under its label, on the next line', () => {
  const [p] = extractParcels(mail({ from: { name: 'GLS France', address: 'no_reply@gls-france.example' }, subject: 'Votre colis arrive bientôt', html: '<p>Votre colis La Boutique est en cours d\'acheminement et sera livré le 14/12 .</p><table><tr><td>Numéro de colis</td></tr><tr><td>00ABCD1E</td></tr><tr><td>Expéditeur</td></tr></table>' }));
  assert.deepEqual([p.carrier, p.number, p.status, p.expectedDate], ['gls', '00ABCD1E', 'in_transit', '2026-12-14']);
});

test('a DHL waybill number, followed by words', () => {
  const m = mail({ from: { name: 'DHL EXPRESS', address: 'noreply@dhl.example' }, subject: 'DHL On Demand Delivery' });
  const [today, ...rest] = extractParcels({ ...m, html: "<div>VOTRE LIVRAISON EST PREVUE POUR AUJOURD'HUI</div><div>La livraison de votre envoi DHL Express avec le bordereau N° 1234567890 de LA BOUTIQUE est prévue pour AUJOURD'HUI .</div><div>Your DHL Express shipment with waybill number 1234567890 from LA BOUTIQUE is scheduled for delivery TODAY .</div>" });
  assert.equal(rest.length, 0);
  assert.deepEqual([today.carrier, today.number, today.status, today.expectedDate], ['dhl', '1234567890', 'out_for_delivery', '2026-12-10']);
  const [done] = extractParcels({ ...m, html: '<div>LIVRÉ !</div><div>Votre envoi DHL Express avec le bordereau N° 1234567890 de LA BOUTIQUE a été livré le 10 déc. 2026 à 13:33.</div>' });
  assert.equal(done.status, 'delivered');
});

test("a shop's tracking page names the carrier in its path", () => {
  const [p] = extractParcels(mail({ subject: 'Votre commande a été expédiée', text: 'Suivez l\'expédition : https://shop.narvar.example/shop/tracking/dhl?tracking_numbers=1234567890&order_number=555&locale=fr_FR' }));
  assert.deepEqual([p.carrier, p.number], ['dhl', '1234567890']);
  assert.equal(p.url, 'https://www.dhl.com/fr-fr/home/tracking.html?tracking-id=1234567890');
});

test('a parcel delivered today is out for delivery', () => {
  assert.equal(statusIn('Votre colis arrive !', 'N° du colis 9L12345678901\nVotre colis sera livré ce jour.'), 'out_for_delivery');
});

test('the "track my order" links of a mail, and what they lead to', () => {
  const m = mail({ subject: 'Votre commande a été expédiée !', html: '<a href="https://click.shop.example/a1">Suivre ma commande</a> <a href="https://click.shop.example/a2">Nos magasins</a> <a href="http://click.shop.example/a3">Suivi</a> <a href="https://click.shop.example/a4"><img alt="Track your order" src="x.png"></a>' });
  assert.deepEqual(trackingAnchors(m), ['https://click.shop.example/a1', 'https://click.shop.example/a4']);
  assert.deepEqual(extractParcels(m), []);
  const [p] = extractParcels(m, 'UTC', ['https://www.laposte.fr/outils/suivre-vos-envois?code=6A12345678901']);
  assert.deepEqual([p.carrier, p.number, p.status, p.merchant], ['colissimo', '6A12345678901', 'in_transit', 'La Boutique']);
});

test('the code to give the courier or to type at the locker', () => {
  assert.equal(codeIn('CODE DE RETRAIT\n441362\nLOCKER'), '441362');
  assert.equal(codeIn('Votre code de livraison est : 4821.'), '4821');
  assert.equal(codeIn('Your pickup code: AB12C3'), 'AB12C3');
  assert.equal(codeIn('Présentez le QR code ou le code confidentiel suivant à votre livreur.\nCODE :\n323128'), '323128');
  // Not codes: a word after the label, a postcode, a promo code.
  assert.equal(codeIn('Partagez votre code de retrait à un proche.'), null);
  assert.equal(codeIn('Code postal : 75001'), null);
  assert.equal(codeIn('Code : 123456 pour 10 % de remise sur votre prochaine commande'), null);
});

test('a locker mail gives the parcel, where it waits and its code', () => {
  const ld = { '@context': 'http://schema.org', '@type': 'ParcelDelivery', trackingNumber: '12345678', trackingUrl: 'https://www.mondialrelay.com/public/permanent/notification.aspx?ens=XX&exp=12345678',
    carrier: { '@type': 'Organization', name: 'Mondial Relay' }, deliveryAddress: { name: 'LOCKER 24/7 SUPERMARCHÉ', streetAddress: '1 rue de la Gare', postalCode: '75001', addressLocality: 'Paris' },
    partOfOrder: { '@type': 'Order', merchant: { name: 'LA BOUTIQUE' }, orderStatus: 'https://schema.org/OrderPickupAvailable' } };
  const html = `<div>Votre colis LA BOUTIQUE n°<a href="https://notification.example/c?q=abc">12345678</a> est</div><div>disponible !</div><table><tr><td><div>CODE DE RETRAIT</div></td><td><div>441362</div></td></tr></table><div>Partagez votre code de retrait à un proche.</div><script type="application/ld+json">${JSON.stringify(ld)}</script>`;
  const [p, ...rest] = extractParcels(mail({ from: { name: 'Mondial Relay', address: 'noreply@mondialrelay.example' }, subject: 'Votre colis 12345678 est disponible', html }));
  assert.equal(rest.length, 0);
  assert.deepEqual([p.carrier, p.number, p.status, p.code, p.merchant], ['mondialrelay', '12345678', 'pickup', '441362', 'La Boutique']);
  assert.equal(p.pickupPoint, 'LOCKER 24/7 SUPERMARCHÉ, 1 rue de la Gare, 75001 Paris');
  assert.equal(p.url, ld.trackingUrl);
  // The same mail without the description block is still read.
  const [q] = extractParcels(mail({ from: { name: 'Mondial Relay', address: 'noreply@mondialrelay.example' }, subject: 'Votre colis 12345678 est disponible', html: html.replace(/<script[\s\S]*<\/script>/, '') }));
  assert.deepEqual([q.carrier, q.number, q.status, q.code], ['mondialrelay', '12345678', 'pickup', '441362']);
});

test('a carrier block that only says "in transit" does not hide a mail that says the parcel is out for delivery', () => {
  const block = (status: string) => `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'ParcelDelivery', trackingNumber: '00ABCD1E', trackingUrl: '',
    deliveryStatus: 'https://schema.org/OrderInTransit', partOfOrder: { '@type': 'Order', merchant: { '@type': 'Organization', name: 'La Boutique' }, orderStatus: `https://schema.org/${status}` } })}</script>`;
  const gls = { name: 'GLS France', address: 'no_reply@gls-france.example' };
  const html = `<div>Bonjour, votre colis est en cours de livraison</div><div>Numéro de colis</div><div>00ABCD1E</div>`;
  const [p] = extractParcels(mail({ from: gls, subject: "Votre colis est en livraison aujourd'hui", html: html + block('OrderInTransit') }));
  assert.deepEqual([p.carrier, p.number, p.status], ['gls', '00ABCD1E', 'out_for_delivery']);
  // The block still wins when it says more than "in transit".
  const [q] = extractParcels(mail({ from: gls, subject: "Votre colis est en livraison aujourd'hui", html: html + block('OrderDelivered') }));
  assert.equal(q.status, 'delivered');
});

test('a delivery slot that "is available" is not a parcel waiting to be collected', () => {
  assert.notEqual(statusIn('L’heure estimée de livraison de votre colis est disponible', 'Bonjour, votre créneau de livraison est maintenant disponible. Consultez votre suivi.'), 'pickup');
  assert.equal(statusIn('Votre colis est disponible', ''), 'pickup');
  // "Vous attendez" (you are waiting) is not "vous attend" (is waiting for you).
  assert.equal(statusIn('Avis d’expédition et facture', 'Vous attendez certainement votre livraison avec impatience.\nVotre commande est en chemin.'), 'in_transit');
  assert.equal(statusIn('', 'Votre colis vous attend au point relais.'), 'pickup');
  assert.equal(statusIn('', 'Vos colis vous attendent en consigne.'), 'pickup');
  assert.equal(statusIn('Votre colis La Boutique est disponible en point relais', ''), 'pickup');
});

test('the proof of a parcel dropped off is a parcel on its way, not one to collect', () => {
  // Mondial Relay describes the parcel one has just sent as "pickup available", at the recipient's locker.
  const ld = { '@context': 'http://schema.org', '@type': 'ParcelDelivery', trackingNumber: '12345678', trackingUrl: 'https://www.mondialrelay.com/public/permanent/notification.aspx?ens&#x3D;XX&amp;exp&#x3D;12345678&amp;pays&#x3D;FR',
    carrier: { '@type': 'Organization', name: 'Mondial Relay' }, deliveryAddress: { name: 'LOCKER 24/7 SUPERMARCHÉ', streetAddress: '1 rue de la Gare', postalCode: '75001', addressLocality: 'Paris' },
    partOfOrder: { '@type': 'Order', merchant: { name: 'La Brocante' }, orderStatus: 'https://schema.org/OrderPickupAvailable' } };
  const html = `<div>Il sera livré dans les meilleurs délais</div><div>Votre colis n° 12345678 déposé a été pris en charge.</div><div>Cet email fait office de preuve de dépôt.</div><script type="application/ld+json">${JSON.stringify(ld)}</script>`;
  const [p] = extractParcels(mail({ from: { name: 'Mondial Relay', address: 'noreply@mondialrelay.example' }, subject: 'Votre colis est entre de bonnes mains', html }));
  assert.deepEqual([p.number, p.status, p.pickupPoint, p.code], ['12345678', 'in_transit', null, null]);
  // The link of the block is written for a web page: its entities are read.
  assert.equal(p.url, 'https://www.mondialrelay.com/public/permanent/notification.aspx?ens=XX&exp=12345678&pays=FR');
});
