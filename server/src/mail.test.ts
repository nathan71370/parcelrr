import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rig, T0 } from './apptest.ts';
import type { Mail } from './extract.ts';
import { dropArrived, handleMail, mailConfigs } from './mail.ts';

test('one mailbox from the IMAP_* variables keeps the historical bookmark', () => {
  const { configs, problems } = mailConfigs({ IMAP_HOST: 'imap.example.com', IMAP_USER: 'me@example.com', IMAP_PASSWORD: 'secret' });
  assert.deepEqual(problems, []);
  assert.deepEqual(configs, [{ host: 'imap.example.com', port: 993, secure: true, user: 'me@example.com', password: 'secret', mailbox: 'INBOX', lookbackDays: 14, key: 'mail' }]);
  assert.deepEqual(mailConfigs({ IMAP_HOST: 'imap.example.com', IMAP_USER: 'me@example.com' }).configs, []);
  assert.equal(mailConfigs({ IMAP_HOST: 'h', IMAP_USER: 'u', IMAP_PASSWORD: 'p', IMAP_PORT: '143', MAIL_LOOKBACK_DAYS: '3' }).configs[0].secure, false);
  assert.equal(mailConfigs({ IMAP_HOST: 'h', IMAP_USER: 'u', IMAP_PASSWORD: 'p', MAIL_LOOKBACK_DAYS: '3' }).configs[0].lookbackDays, 3);
});

test('extra mailboxes inherit from the first one and each has its own bookmark', () => {
  const { configs, problems } = mailConfigs({
    IMAP_HOST: 'imap.example.com', IMAP_USER: 'me@example.com', IMAP_PASSWORD: 'secret', IMAP_MAILBOX: 'Parcels',
    IMAP_EXTRA_ACCOUNTS: JSON.stringify([
      { user: 'Shop@Example.com', password: 'two' },
      { host: 'imap.example.org', port: 143, user: 'other@example.org', password: 'three', mailbox: 'INBOX' },
    ]),
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(configs.map((c) => [c.key, c.host, c.port, c.secure, c.user, c.mailbox]), [
    ['mail', 'imap.example.com', 993, true, 'me@example.com', 'Parcels'],
    ['mail:shop@example.com', 'imap.example.com', 993, true, 'Shop@Example.com', 'Parcels'],
    ['mail:other@example.org', 'imap.example.org', 143, false, 'other@example.org', 'INBOX'],
  ]);
  assert.equal(new Set(configs.map((c) => c.key)).size, 3);
});

test('extra mailboxes work without a first one, and bad entries are reported without stopping the rest', () => {
  const alone = mailConfigs({ IMAP_EXTRA_ACCOUNTS: '[{"host":"imap.example.org","user":"a@example.org","password":"x"}]' });
  assert.deepEqual([alone.configs.length, alone.configs[0].key, alone.problems.length], [1, 'mail:a@example.org', 0]);
  const mixed = mailConfigs({
    IMAP_HOST: 'imap.example.com', IMAP_USER: 'me@example.com', IMAP_PASSWORD: 'secret',
    IMAP_EXTRA_ACCOUNTS: '[{"user":"a@example.com"},{"user":"ME@example.com","password":"x"},{"user":"b@example.com","password":"y"},{"user":"b@example.com","password":"y"}]',
  });
  assert.deepEqual(mixed.configs.map((c) => c.user), ['me@example.com', 'b@example.com']);
  assert.equal(mixed.problems.length, 3);
  assert.deepEqual(mailConfigs({ IMAP_EXTRA_ACCOUNTS: 'not json' }), { configs: [], problems: ['IMAP_EXTRA_ACCOUNTS is not a JSON list'] });
  assert.ok(!mixed.problems.join(' ').includes('secret'));
});

test('after a first reading, parcels that have already arrived are left out', async () => {
  const r = rig();
  const mail = (subject: string, number: string, date = T0): Mail => ({ from: { name: 'La Boutique', address: 'commandes@laboutique.example' }, subject, text: `Numéro de suivi : ${number}`, html: '', date });
  await handleMail(r.ctx, mail('Votre commande a été expédiée', 'ZZ11111111111'), { silent: true });
  const before = (r.db.prepare('SELECT MAX(id) AS id FROM parcels').get() as { id: number }).id;
  await handleMail(r.ctx, mail('Votre commande a été expédiée', 'ZZ22222222222'), { silent: true });
  await handleMail(r.ctx, mail('Votre commande a été expédiée', 'ZZ33333333333'), { silent: true });
  await handleMail(r.ctx, mail('Votre colis a été livré', 'ZZ33333333333', T0 + 1000), { silent: true });
  await handleMail(r.ctx, mail('Votre colis a été livré', 'ZZ11111111111', T0 + 1000), { silent: true });
  assert.equal(dropArrived(r.ctx, before), 1);
  const left = (await r.get('/api/state')).body.parcels.map((p: { number: string; status: string }) => [p.number, p.status]).sort();
  assert.deepEqual(left, [['ZZ11111111111', 'delivered'], ['ZZ22222222222', left[1][1]]]);
  assert.equal(r.sent.length, 0);
});
