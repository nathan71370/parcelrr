// Notifications. Every channel whose settings are filled in receives every notification:
// Gotify, ntfy, an Apprise API server (which reaches a hundred other services), or a plain webhook.
import type { NotifyKind, Parcel } from './types.ts';

export type Notification = {
  kind: NotifyKind | 'test';
  title: string;
  message: string;
  /** opened when the notification is tapped */
  url: string | null;
  parcel?: Parcel;
};

export type Channel = { key: string; send(n: Notification): Promise<void> };

export type NotifyEnv = {
  gotifyUrl?: string; gotifyToken?: string; gotifyPriority?: number;
  ntfyUrl?: string; ntfyToken?: string;
  appriseUrl?: string;
  webhookUrl?: string; webhookAuthorization?: string;
};

const TIMEOUT_MS = 10_000;

async function post(f: typeof fetch, url: string, body: unknown, headers: Record<string, string> = {}): Promise<void> {
  const res = await f(url, { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** The channels the environment switches on. */
export function channelsFrom(env: NotifyEnv, f: typeof fetch = fetch): Channel[] {
  const channels: Channel[] = [];
  if (env.gotifyUrl && env.gotifyToken) {
    const url = `${env.gotifyUrl.replace(/\/+$/, '')}/message`;
    const token = env.gotifyToken;
    const priority = env.gotifyPriority ?? 5;
    channels.push({
      key: 'gotify',
      send: (n) => post(f, url, { title: n.title, message: n.message, priority, ...(n.url ? { extras: { 'client::notification': { click: { url: n.url } } } } : {}) }, { 'X-Gotify-Key': token }),
    });
  }
  if (env.ntfyUrl) {
    // https://ntfy.example/my-topic → JSON publishing on the server root, which keeps accents intact.
    const u = new URL(env.ntfyUrl);
    const topic = u.pathname.replace(/^\/+|\/+$/g, '');
    const root = `${u.origin}/`;
    const auth = env.ntfyToken ? { Authorization: `Bearer ${env.ntfyToken}` } : undefined;
    if (topic) channels.push({ key: 'ntfy', send: (n) => post(f, root, { topic, title: n.title, message: n.message, ...(n.url ? { click: n.url } : {}) }, auth) });
  }
  if (env.appriseUrl) {
    const url = env.appriseUrl;
    channels.push({ key: 'apprise', send: (n) => post(f, url, { title: n.title, body: n.url ? `${n.message}\n${n.url}` : n.message, type: n.kind === 'problem' ? 'warning' : 'info' }) });
  }
  if (env.webhookUrl) {
    const url = env.webhookUrl;
    const auth = env.webhookAuthorization ? { Authorization: env.webhookAuthorization } : undefined;
    channels.push({ key: 'webhook', send: (n) => post(f, url, { event: n.kind, title: n.title, message: n.message, url: n.url, parcel: n.parcel ?? null }, auth) });
  }
  return channels;
}

/** Sends to every channel. Never throws: returns what failed, by channel. */
export async function sendAll(channels: Channel[], n: Notification): Promise<{ channel: string; error: string }[]> {
  const results = await Promise.allSettled(channels.map((c) => c.send(n)));
  return results.flatMap((r, i) => (r.status === 'rejected' ? [{ channel: channels[i].key, error: r.reason instanceof Error ? r.reason.message : String(r.reason) }] : []));
}
