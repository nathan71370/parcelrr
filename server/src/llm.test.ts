import assert from 'node:assert/strict';
import { test } from 'node:test';
import { T0 } from './apptest.ts';
import { extractParcels, type Mail } from './extract.ts';
import { buildPrompt, mergeAnswer, providerOf } from './llm.ts';

const mail: Mail = { from: { name: 'Atelier Machin', address: 'bonjour@machin.example' }, subject: 'C’est parti !', text: 'Votre paquet voyage avec GLS sous la référence 12345678901.\nIl devrait arriver vendredi.\nhttps://machin.example/suivi/abc', html: '', date: T0 };

test('the answer is kept only where the mail confirms it', () => {
  assert.deepEqual(extractParcels(mail), []);
  const found = mergeAnswer({ parcels: [
    { trackingNumber: '12345678901', carrier: 'gls', trackingUrl: 'https://machin.example/suivi/abc', merchant: 'Atelier Machin', status: 'in_transit', code: null, pickupPoint: null, expectedDate: '2026-12-11' },
    { trackingNumber: '99999999999', carrier: 'gls', trackingUrl: '', merchant: '', status: '', expectedDate: '' },
    { trackingNumber: '12345678901', carrier: 'gls', trackingUrl: 'https://evil.example/', merchant: '', status: 'teleported', expectedDate: '1999-01-01' },
  ] }, mail, []);
  assert.deepEqual(found, [{ number: '12345678901', carrier: 'gls', url: 'https://gls-group.com/FR/fr/suivi-colis/?match=12345678901', merchant: 'Atelier Machin', status: 'in_transit', code: null, pickupPoint: null, expectedDate: '2026-12-11' }]);
  assert.deepEqual(mergeAnswer(null, mail, []), []);
  assert.deepEqual(mergeAnswer('nonsense', mail, []), []);
});

test('what the rules found is completed, not replaced', () => {
  const rules = [{ number: '12345678901', carrier: 'other', url: null, merchant: null, status: null, expectedDate: null }];
  const [f] = mergeAnswer({ parcels: [{ trackingNumber: '12345678901', carrier: 'gls', trackingUrl: '', merchant: 'Atelier Machin', status: 'in_transit', expectedDate: '' }] }, mail, rules);
  assert.deepEqual([f.carrier, f.merchant, f.status, f.url], ['gls', 'Atelier Machin', 'in_transit', 'https://gls-group.com/FR/fr/suivi-colis/?match=12345678901']);
});

test('the prompt carries the mail, and the provider is guessed from the key', () => {
  const p = buildPrompt(mail, 'Europe/Paris');
  assert.match(p.system, /sent on 2026-12-10/);
  assert.match(p.user, /Subject: C’est parti !/);
  assert.match(p.user, /https:\/\/machin\.example\/suivi\/abc/);
  assert.equal(providerOf('sk-ant-xyz'), 'anthropic');
  assert.equal(providerOf('gsk_xyz'), 'openai');
  assert.equal(providerOf('gsk_xyz', 'claude'), 'anthropic');
});
