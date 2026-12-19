import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rig, T0 } from './apptest.ts';
import type { Mail } from './extract.ts';
import { fold, ignorePhrases, matchesIgnore, orderRefsIn } from './ignore.ts';
import { handleMail } from './mail.ts';

const mail = (subject: string, text: string, html = '', date = T0): Mail => ({ from: { name: 'La Boutique', address: 'commandes@laboutique.example' }, subject, text, html, date });
const PHRASES = ignorePhrases('Villeneuve sur Lot; Dupont ;47300 Pujols;- Pujols;;ab');

test('phrases are folded: case, accents, spaces and hyphens do not matter', () => {
  assert.equal(fold('  Villeneuve-Sur-Lôt \n'), 'villeneuve sur lot');
  assert.deepEqual(PHRASES, ['villeneuve sur lot', 'dupont', '47300 pujols', 'pujols']);
  assert.deepEqual(ignorePhrases(undefined), []);
  assert.equal(matchesIgnore(mail('Expédié', 'Livraison à : Camille - VILLENEUVE-SUR-LOT'), PHRASES), true);
  assert.equal(matchesIgnore(mail('Expédié', 'Adresse de livraison JEAN DUPONT 12 rue des Lilas 47300  PUJOLS'), PHRASES), true);
  assert.equal(matchesIgnore(mail('Expédié', '', '<table><tr><td>Livraison à</td><td>Camille&nbsp;- Villeneuve&#8209;sur&#8209;Lot</td></tr></table>'), ['villeneuve']), true);
  assert.equal(matchesIgnore(mail('Colis pour Dupont', ''), PHRASES), true);
});

test('a phrase matches whole words only, and the owner’s own orders are untouched', () => {
  assert.equal(matchesIgnore(mail('Expédié', 'Livraison à : Alex - Montréal'), PHRASES), false);
  assert.equal(matchesIgnore(mail('Expédié', 'Livraison à : Alex Dupontel, Pujolsville'), PHRASES), false);
  assert.equal(matchesIgnore(mail('Expédié', 'Livraison à : Camille - Villeneuve'), PHRASES), false);
  assert.equal(matchesIgnore(mail('Expédié', 'anything'), []), false);
});

test('order numbers are read from a mail', () => {
  assert.deepEqual(orderRefsIn(mail('Commandé : « Lampe »', 'Commande n° 403-1234567-7654321\nTotal 12 €')), ['403-1234567-7654321']);
  assert.deepEqual(orderRefsIn(mail('Your order #AB-123456 has shipped', '')), ['AB-123456']);
  assert.deepEqual(orderRefsIn(mail('Votre commande expédiée', 'Votre commande est en route. Merci de votre commande !')), []);
});

test('a mail that holds a phrase creates nothing, and neither do the mails that follow about the same order', async () => {
  const lines: string[] = [];
  const r = rig({ ignoreText: PHRASES, log: (m) => lines.push(m) });
  // The order confirmation gives the address; the carrier's mails that follow do not.
  assert.deepEqual(await handleMail(r.ctx, mail('Commandé : « Lampe »', 'Commande n° 403-1234567-7654321\nLivraison à : Camille - Villeneuve sur Lot')), { created: 0, updated: 0 });
  assert.deepEqual(await handleMail(r.ctx, mail('Votre commande a été expédiée', 'Commande n° 403-1234567-7654321\nNuméro de suivi : ZZ55555555555')), { created: 0, updated: 0 });
  assert.deepEqual(await handleMail(r.ctx, mail('Votre colis est en cours de livraison', 'Numéro de suivi : ZZ55555555555')), { created: 0, updated: 0 });
  // An order of the owner goes through as before.
  assert.deepEqual(await handleMail(r.ctx, mail('Votre commande a été expédiée', 'Commande n° 403-7654321-1234567\nLivraison à : Alex - Montréal\nNuméro de suivi : ZZ66666666666')), { created: 1, updated: 0 });
  assert.deepEqual((await r.get('/api/state')).body.parcels.map((p: { number: string }) => p.number), ['ZZ66666666666']);
  assert.equal(lines.filter((l) => l.includes('left alone')).length, 3);
  assert.equal(lines.some((l) => /Camille|Villeneuve|Lampe/i.test(l)), false);
});

test('a parcel that already exists is no longer updated once its order is ignored', async () => {
  const r = rig({ ignoreText: PHRASES });
  assert.deepEqual(await handleMail(r.ctx, mail('Votre commande a été expédiée', 'Numéro de suivi : ZZ77777777777')), { created: 1, updated: 0 });
  assert.deepEqual(await handleMail(r.ctx, mail('Votre colis arrive', 'Numéro de suivi : ZZ77777777777\nAdresse de livraison JEAN DUPONT')), { created: 0, updated: 0 });
  assert.deepEqual(await handleMail(r.ctx, mail('Votre colis a été livré', 'Numéro de suivi : ZZ77777777777', '', T0 + 1000)), { created: 0, updated: 0 });
  assert.notEqual((await r.get('/api/state')).body.parcels[0].status, 'delivered');
});
