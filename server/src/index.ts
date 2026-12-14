import { serve } from '@hono/node-server';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import type { Trackers } from './carriers/index.ts';
import { createGlsTracker } from './carriers/gls.ts';
import { createLaPosteTracker } from './carriers/laposte.ts';
import { dayIn, DEFAULT_TIME_ZONE } from './dates.ts';
import { openDb } from './db.ts';
import { createAnthropicClient, createEnricher, createOpenAiClient, providerOf } from './llm.ts';
import { createFollower } from './follow.ts';
import { createMailReader, type MailConfig } from './mail.ts';
import { channelsFrom } from './notify.ts';

const env = (k: string) => process.env[k]?.trim() || undefined;
const num = (k: string, fallback: number, min: number) => {
  const n = Number(env(k));
  return Number.isFinite(n) && n >= min ? n : fallback;
};
const port = Number(process.env.PORT ?? 3000);
const here = fileURLToPath(new URL('.', import.meta.url));
const dataDir = process.env.DATA_DIR ?? join(here, '..', '..', 'data');
const staticDir = process.env.STATIC_DIR ?? join(here, '..', '..', 'client', 'dist');
const log = (message: string) => console.log(`[parcelrr] ${message}`);

// The time zone decides what "today" is: "arrives today" turns at midnight, local time.
const timeZone = env('PARCELRR_TZ') ?? env('TZ') ?? DEFAULT_TIME_ZONE;
try {
  dayIn(Date.now(), timeZone);
} catch {
  console.error(`Unknown time zone: "${timeZone}". Use an IANA name, for example Europe/Paris or America/Montreal.`);
  process.exit(1);
}
const lang = env('PARCELRR_LANG')?.toLowerCase().startsWith('fr') ? 'fr' : 'en';

const trackers: Trackers = {};
const laPosteKey = env('LAPOSTE_API_KEY');
if (laPosteKey) trackers.laposte = createLaPosteTracker({ apiKey: laPosteKey });
// GLS France needs no key: the link of its mails is enough. GLS_TRACKING=false leaves these parcels to their mails.
if (env('GLS_TRACKING') !== 'false') trackers.gls = createGlsTracker();

let channels;
try {
  channels = channelsFrom({
    gotifyUrl: env('GOTIFY_URL'), gotifyToken: env('GOTIFY_TOKEN'), gotifyPriority: num('GOTIFY_PRIORITY', 5, 0),
    ntfyUrl: env('NTFY_URL'), ntfyToken: env('NTFY_TOKEN'),
    appriseUrl: env('APPRISE_URL'),
    webhookUrl: env('WEBHOOK_URL'), webhookAuthorization: env('WEBHOOK_AUTHORIZATION'),
  });
} catch {
  console.error('A notification address is not a valid URL: check GOTIFY_URL, NTFY_URL, APPRISE_URL and WEBHOOK_URL.');
  process.exit(1);
}

const followLinks = env('MAIL_FOLLOW_LINKS') === 'true';
const llmKey = env('LLM_API_KEY');
const llmProvider = llmKey ? providerOf(llmKey, env('LLM_PROVIDER')) : undefined;
const llm = !llmKey
  ? undefined
  : llmProvider === 'anthropic'
    ? createAnthropicClient({ apiKey: llmKey, model: env('LLM_MODEL') ?? 'claude-haiku-5-5' })
    : createOpenAiClient({ baseUrl: env('LLM_BASE_URL') ?? 'https://api.groq.com/openai/v1', apiKey: llmKey, model: env('LLM_MODEL') ?? 'openai/gpt-oss-20b' });

const imapHost = env('IMAP_HOST');
const imapUser = env('IMAP_USER');
const imapPassword = env('IMAP_PASSWORD');
const imapPort = num('IMAP_PORT', 993, 1);
const mailConfig: MailConfig | undefined = imapHost && imapUser && imapPassword
  ? { host: imapHost, port: imapPort, secure: (env('IMAP_TLS') ?? (imapPort === 143 ? 'false' : 'true')) !== 'false', user: imapUser, password: imapPassword, mailbox: env('IMAP_MAILBOX') ?? 'INBOX', lookbackDays: num('MAIL_LOOKBACK_DAYS', 14, 0) }
  : undefined;

const db = openDb(join(dataDir, 'parcelrr.db'));
const mcpToken = env('MCP_TOKEN');
const { app, refresh } = createApp({
  db, staticDir, timeZone, lang, trackers, channels, llm: !!llm, mcpToken, log,
  keepDays: num('DELIVERED_KEEP_DAYS', 14, 1),
  mail: mailConfig ? (ctx) => createMailReader(ctx, mailConfig, llm ? createEnricher(llm, timeZone) : undefined, followLinks ? createFollower() : undefined) : undefined,
});

serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, (info) => {
  log(`listening on http://0.0.0.0:${info.port} (mail: ${mailConfig ? `${mailConfig.user} on ${mailConfig.host}${followLinks ? ', following tracking links' : ''}` : 'off'}, live tracking: ${Object.keys(trackers).join(', ') || 'off'}, notifications: ${channels.map((c) => c.key).join(', ') || 'off'}, AI: ${llmProvider ?? 'off'}, MCP: ${mcpToken ? 'on' : 'off'}, time zone: ${timeZone}, language: ${lang})`);
});

// Mails and carriers are checked in the background, every few minutes.
const everyMs = num('CHECK_INTERVAL_MINUTES', 10, 1) * 60_000;
setTimeout(() => void refresh(), 5_000);
setInterval(() => void refresh(), everyMs);
