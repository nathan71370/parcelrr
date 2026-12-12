import assert from 'node:assert/strict';
import { test } from 'node:test';
import { channelsFrom, sendAll, type Notification } from './notify.ts';

const n: Notification = { kind: 'delivered', title: 'Fnac · Livré', message: 'Votre colis est livré', url: 'https://track.example/1' };

test('each channel speaks its own protocol', async () => {
  const calls: { url: string; headers: Headers; body: any }[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return new Response('{}', { status: String(url).includes('broken') ? 500 : 200 });
  }) as typeof fetch;
  const channels = channelsFrom({
    gotifyUrl: 'https://gotify.example/', gotifyToken: 'TOK', gotifyPriority: 7,
    ntfyUrl: 'https://ntfy.example/parcels', ntfyToken: 'tk_1',
    appriseUrl: 'https://apprise.example/notify/home',
    webhookUrl: 'https://broken.example/hook', webhookAuthorization: 'Basic abc',
  }, f);
  assert.deepEqual(channels.map((c) => c.key), ['gotify', 'ntfy', 'apprise', 'webhook']);
  const failed = await sendAll(channels, n);
  assert.deepEqual(failed, [{ channel: 'webhook', error: 'HTTP 500' }]);
  const [gotify, ntfy, apprise, hook] = calls;
  assert.equal(gotify.url, 'https://gotify.example/message');
  assert.equal(gotify.headers.get('x-gotify-key'), 'TOK');
  assert.deepEqual(gotify.body, { title: n.title, message: n.message, priority: 7, extras: { 'client::notification': { click: { url: n.url } } } });
  assert.equal(ntfy.url, 'https://ntfy.example/');
  assert.equal(ntfy.headers.get('authorization'), 'Bearer tk_1');
  assert.deepEqual(ntfy.body, { topic: 'parcels', title: n.title, message: n.message, click: n.url });
  assert.deepEqual(apprise.body, { title: n.title, body: `${n.message}\n${n.url}`, type: 'info' });
  assert.equal(hook.headers.get('authorization'), 'Basic abc');
  assert.equal(hook.body.event, 'delivered');
});

test('nothing set, nothing sent', () => {
  assert.deepEqual(channelsFrom({ gotifyUrl: 'https://gotify.example' }), []);
});
