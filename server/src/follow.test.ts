import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFollower, type Lookup } from './follow.ts';

const publicLookup: Lookup = async () => [{ address: '203.0.113.7', family: 4 }];
const redirects = (map: Record<string, string>) => {
  const asked: string[] = [];
  const fetcher = (async (input: URL | string) => {
    const url = String(input);
    asked.push(url);
    return map[url] ? new Response(null, { status: 302, headers: { location: map[url] } }) : new Response('<html></html>', { status: 200 });
  }) as typeof fetch;
  return { asked, fetcher };
};

test('follows redirects to the end and reports every address passed through', async () => {
  const { asked, fetcher } = redirects({ 'https://click.shop.example/a1': 'https://shop.example/track?id=9', 'https://shop.example/track?id=9': '/carrier?code=6A12345678901' });
  const seen = await createFollower({ fetch: fetcher, lookup: publicLookup })(['https://click.shop.example/a1']);
  assert.deepEqual(seen, ['https://shop.example/track?id=9', 'https://shop.example/carrier?code=6A12345678901']);
  assert.equal(asked.length, 3);
});

test('never visits a private or unusual address', async () => {
  const { asked, fetcher } = redirects({ 'https://click.shop.example/a1': 'https://router.example/admin' });
  const lookup: Lookup = async (host) => [{ address: host === 'router.example' ? '192.168.1.1' : '203.0.113.7', family: 4 }];
  const follow = createFollower({ fetch: fetcher, lookup });
  assert.deepEqual(await follow(['http://click.shop.example/a1', 'https://127.0.0.1/x', 'https://localhost/x', 'https://shop.example:8443/x', 'https://[::1]/x']), []);
  // The redirect is reported (it is only an address) but not visited.
  assert.deepEqual(await follow(['https://click.shop.example/a1']), ['https://router.example/admin']);
  assert.deepEqual(asked, ['https://click.shop.example/a1']);
  const mapped: Lookup = async () => [{ address: '::ffff:10.0.0.5', family: 6 }];
  assert.deepEqual(await createFollower({ fetch: fetcher, lookup: mapped })(['https://click.shop.example/a1']), []);
});

test('stops after a few links and a few hops, and survives a failure', async () => {
  const loop = redirects({ 'https://a.example/1': 'https://a.example/1' });
  assert.equal((await createFollower({ fetch: loop.fetcher, lookup: publicLookup, maxHops: 4 })(['https://a.example/1'])).length, 4);
  const failing = (async () => { throw new Error('down'); }) as unknown as typeof fetch;
  assert.deepEqual(await createFollower({ fetch: failing, lookup: publicLookup })(['https://a.example/1']), []);
  const many = redirects({});
  await createFollower({ fetch: many.fetcher, lookup: publicLookup, maxLinks: 2 })(['https://a.example/1', 'https://a.example/2', 'https://a.example/3']);
  assert.equal(many.asked.length, 2);
});
