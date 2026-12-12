// Many shops hide the carrier's tracking page behind their own click tracker ("Track my order" → a link that says
// nothing). This follows such a link, redirect after redirect, without ever reading a page: the addresses it passes
// through are enough for extract.ts to recognise a carrier and a tracking number. Opt-in (MAIL_FOLLOW_LINKS).
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/** Addresses a mail must never make the server visit: its own machine and the private network around it. */
const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');
const isPrivate = (address: string, family: number): boolean => {
  const mapped = family === 6 ? address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i) : null;
  return mapped ? PRIVATE.check(mapped[1], 'ipv4') : PRIVATE.check(address, family === 6 ? 'ipv6' : 'ipv4');
};

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;
const systemLookup: Lookup = (host) => dnsLookup(host, { all: true });

async function isPublic(url: URL, lookup: Lookup): Promise<boolean> {
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) || !host.includes('.')) return false;
  try {
    const addresses = await lookup(host);
    return addresses.length > 0 && addresses.every((a) => !isPrivate(a.address, a.family));
  } catch {
    return false;
  }
}

export type Follower = (links: string[]) => Promise<string[]>;

/** Returns every address the links redirect to. Never throws; a link that leads nowhere gives nothing. */
export function createFollower(opts: { fetch?: typeof fetch; lookup?: Lookup; maxLinks?: number; maxHops?: number; timeoutMs?: number } = {}): Follower {
  const doFetch = opts.fetch ?? fetch;
  const lookup = opts.lookup ?? systemLookup;
  const { maxLinks = 3, maxHops = 5, timeoutMs = 8_000 } = opts;
  return async (links) => {
    const seen: string[] = [];
    for (const link of links.slice(0, maxLinks)) {
      let current = link;
      for (let hop = 0; hop < maxHops; hop++) {
        let url: URL;
        try { url = new URL(current); } catch { break; }
        if (!(await isPublic(url, lookup))) break;
        let next: string | null = null;
        try {
          const res = await doFetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'Mozilla/5.0 (compatible; Parcelrr)', accept: 'text/html' } });
          await res.body?.cancel().catch(() => {});
          const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
          next = location ? new URL(location, url).toString() : null;
        } catch { break; }
        if (!next) break;
        seen.push(next);
        current = next;
      }
    }
    return seen;
  };
}
