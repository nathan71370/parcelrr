<div align="center">

<img src="client/public/icons/icon-192.png" width="96" alt="" />

# Parcelrr

**Your parcels, found in your mail and followed to your door.**

A small self-hosted app that reads your mailbox, finds the parcels on their way, follows them and tells you when one arrives.

[![Docker image](https://github.com/nathan71370/parcelrr/actions/workflows/docker.yml/badge.svg)](https://github.com/nathan71370/parcelrr/actions/workflows/docker.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-black)](LICENSE)

<a href="https://buymeacoffee.com/AzRoDoRzA"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="40"></a>

</div>

![The list of parcels: two arriving today, one to collect, three on the way, two delivered](docs/screenshots/parcels.png)

## What it does

- **Finds parcels in your mail.** Parcelrr reads your mailbox over IMAP, read-only, and picks up the tracking links and tracking numbers of shipping mails: carrier, number, shop, announced delivery day. Nothing to type, nothing to forward. It never marks a mail as read, moves or deletes one, and it stores none.
- **Follows them.** Colissimo, Chronopost and La Poste tracked letters are asked live through La Poste's free API. GLS France parcels are asked live too, with the link of GLS's own mails and no key: status, and on the day of delivery the driver's time window ("between 10:40 and 12:25"). FedEx parcels are asked live through FedEx's free Track API. Every other carrier is followed through the mails it sends you ("shipped", "out for delivery", "ready to collect", "delivered"). Carriers are small modules: adding one that has an API is one file.
- **Knows the carriers you use.** Colissimo, Chronopost, La Poste, Mondial Relay, DPD, DHL, UPS, GLS, FedEx, Colis Privé, Relais Colis and Amazon's own deliveries are recognised from their links and number shapes, even behind a shop's click tracker.
- **Keeps the code you will need.** When a mail gives a code to tell the courier or to type at a locker, Parcelrr keeps it on the parcel, with the pickup point: it is in the notification, on the parcel's sheet and in the assistant's answers.
- **Tells you.** Notifications on Gotify, ntfy, any service Apprise knows, or a plain webhook: new parcel, out for delivery, delivery window announced, ready at a pickup point, delivered, problem. You choose which ones in the app.
- **Answers "what arrives today?"** on the first screen, on `/api/today` for a morning summary, and to an AI assistant through its MCP server.
- **Optional AI reading.** With an API key (Claude or any OpenAI-compatible service), shipping mails the rules cannot fully read are also read by an LLM. Whatever it answers is checked against the mail: a number that is not written in the mail is thrown away.
- **Small.** One container, one SQLite file, no account. French and English, light and dark, installable on a phone.

<table>
  <tr>
    <td><img src="docs/screenshots/parcel.png" alt="A parcel: its status, tracking number, link and history" /></td>
    <td><img src="docs/screenshots/settings.png" alt="Settings: mailbox, live tracking, notification choices, assistant" /></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/dark.png" alt="The same list in dark mode" /></td>
    <td align="center"><img src="docs/screenshots/phone.png" width="260" alt="The list of parcels on a phone" /></td>
  </tr>
</table>

## Install

All you need is Docker. The image is prebuilt for `linux/amd64` and `linux/arm64`, and published as
`ghcr.io/nathan71370/parcelrr`: nothing to clone or build.

```sh
curl -O https://raw.githubusercontent.com/nathan71370/parcelrr/main/compose.yaml
curl -o .env https://raw.githubusercontent.com/nathan71370/parcelrr/main/.env.example
# fill in your mailbox in .env, then
docker compose up -d
```

Then open <http://localhost:3000>.

> [!WARNING]
> Parcelrr has **no login**: anyone who can reach it reads and changes everything. Keep it on your local network or
> behind a VPN, or put an authentication proxy in front of it. Never expose it to the Internet as is.

Without Compose, the same image runs on its own, with the same `.env`:

```sh
docker run -d --name parcelrr -p 3000:3000 -v parcelrr-data:/data --env-file .env ghcr.io/nathan71370/parcelrr:latest
```

Behind Traefik, use [`compose.traefik.yaml`](compose.traefik.yaml) and set `PARCELRR_HOST`. To build the image from
source instead of pulling it, add [`compose.build.yaml`](compose.build.yaml).

### Your mailbox

Any IMAP mailbox works. For Gmail: `IMAP_HOST=imap.gmail.com`, your address as `IMAP_USER`, and an
[app password](https://myaccount.google.com/apppasswords) as `IMAP_PASSWORD` (not your account password).

The first reading of a mailbox goes back `MAIL_LOOKBACK_DAYS` days and fills the list without sending a notification
for each old parcel; parcels that have already arrived are left out. After that, new mails are read every
`CHECK_INTERVAL_MINUTES` minutes.

To read several mailboxes, list the others in `IMAP_EXTRA_ACCOUNTS`, a JSON list where each entry gives `user` and
`password` (and `host`, `port`, `tls`, `mailbox` when they differ from the first mailbox):

```sh
IMAP_EXTRA_ACCOUNTS='[{"user":"shop@example.com","password":"app-password"}]'
```

Each mailbox has its own bookmark, and one that cannot be read does not stop the others: its error shows in the
settings sheet.

### Orders that are not for you

Orders placed with your account for someone else (a gift sent to your parents, say) would fill the list with parcels
you will never receive. Give `MAIL_IGNORE_TEXT` what their delivery address shows, phrases separated by `;`:

```sh
MAIL_IGNORE_TEXT=Springfield;Jane Doe;75000 Paris
```

A mail whose subject or text holds one of the phrases is left alone. Case, accents and hyphens do not matter, and a
phrase only matches whole words. The order and tracking numbers of such a mail are remembered (not its content), so
the carrier's later mails about the same order are left alone as well, and a parcel that already exists for it is
no longer updated. Each mail left alone is one line in the log, without its content.

### Mails pushed by another program

If something of yours already reads the mailbox (a sorting script, a mail agent), Parcelrr does not have to open it a
second time: leave the `IMAP_*` variables empty, set `MCP_TOKEN`, and have that program send each new mail as it is.

```sh
curl -X POST "https://your-host/api/mail?mailbox=me@example.com" \
  -H "Authorization: Bearer $MCP_TOKEN" -H "Content-Type: message/rfc822" --data-binary @mail.eml
```

The body is the raw message (RFC 822; only the first 1.5 MB is read), `mailbox` says where it comes from and is only
shown in the settings sheet. Send every mail, not only the ones that look like a shipment: Parcelrr decides, with the
same rules, link following, AI reading and notifications as for a mailbox it reads itself. A mail is handled once,
by its `Message-ID`, so sending one again after a failure is safe; nothing of the mail is stored. The answer is
`{duplicate, created, updated}`. Both ways can be used together.

### Configuration

Everything is set through environment variables; [`.env.example`](.env.example) explains each one.

| Variable | What it does | Default |
| --- | --- | --- |
| `IMAP_HOST`, `IMAP_PORT`, `IMAP_USER`, `IMAP_PASSWORD` | The mailbox to read. Mail reading is off while one is empty. | port `993` |
| `IMAP_MAILBOX` | Folder to read. | `INBOX` |
| `IMAP_EXTRA_ACCOUNTS` | More mailboxes to read, as a JSON list (see above). | none |
| `MAIL_LOOKBACK_DAYS` | How far back the first reading goes. | `14` |
| `MAIL_IGNORE_TEXT` | Phrases separated by `;`. A mail that holds one creates no parcel (see below). | none |
| `MAIL_FOLLOW_LINKS` | `true` follows a mail's "track my order" link when the mail gives no tracking number (redirects only; the shop sees a click). | `false` |
| `CHECK_INTERVAL_MINUTES` | How often mails and carriers are checked. | `10` |
| `DELIVERED_KEEP_DAYS` | Delivered parcels are archived after this long. | `14` |
| `LAPOSTE_API_KEY` | Live tracking of Colissimo, Chronopost and tracked letters. Free key on [developer.laposte.fr](https://developer.laposte.fr) ("Suivi v2"); the site asks for a La Poste business account. Without a key these parcels are followed through their mails. | off |
| `FEDEX_API_KEY`, `FEDEX_SECRET_KEY` | Live tracking of FedEx parcels (status, expected day, delivery window). Free keys on [developer.fedex.com](https://developer.fedex.com): a project with the "Track API", production keys. Without them these parcels are followed through their mails. | off |
| `GLS_TRACKING` | Live tracking of GLS France parcels and their delivery window, from the link of GLS's mails. It asks the service behind GLS's own tracking page, which is not a documented API and may change; `false` follows these parcels through their mails only. | `true` |
| `GOTIFY_URL`, `GOTIFY_TOKEN`, `GOTIFY_PRIORITY` | Notifications on Gotify (an application token). | off, priority `5` |
| `NTFY_URL`, `NTFY_TOKEN` | Notifications on ntfy: the full topic address, and a token if the topic is protected. | off |
| `APPRISE_URL` | Notifications through an [Apprise API](https://github.com/caronc/apprise-api) server (its `/notify/…` address). | off |
| `WEBHOOK_URL`, `WEBHOOK_AUTHORIZATION` | A JSON `POST` `{event, title, message, url, parcel}` to any address. | off |
| `LLM_API_KEY`, `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_MODEL` | AI reading of unclear mails: an Anthropic key, or any OpenAI-compatible service. The text of shipping mails is then sent to that service. | off |
| `LLM_WHEN` | `needed`: the rules read first and the LLM is asked only about a mail they cannot settle (no tracking number in a mail that announces a shipment, unknown carrier, no status, shop not named on a new parcel). `always`: every mail that looks like a shipment is sent. The log says which read each mail, and why. | `needed` |
| `MCP_TOKEN` | Switches on the MCP server on `/mcp` and the mail push on `POST /api/mail`, both protected by this token. | off |
| `HOME_URL` | Address of a start page listing your apps: a home button in the header leads there. | no button |
| `PARCELRR_TZ` | Time zone that decides what "today" is. | `Europe/Paris` |
| `PARCELRR_LANG` | Language of notifications, `en` or `fr`. | `en` |

Which events send a notification is chosen in the app, under Settings, where a button sends a test.

### API

No token, like the rest of the app: the network is the protection.

- `GET /api/today`: what is expected today, `{today, arriving, pickup, problems}`. Made for a morning summary.
- `GET /api/parcels`, `GET /api/parcels?number=…`, `GET /api/parcels/:id` (with its history).
- `POST /api/parcels` `{number | url, carrier?, title?, expectedDate?}`, `PATCH` and `DELETE /api/parcels/:id`.
- `POST /api/refresh`: read the mailbox and ask the carriers now.
- `POST /api/mail`: the one entry that needs the token, see [Mails pushed by another program](#mails-pushed-by-another-program).

### MCP server

Set `MCP_TOKEN` (for example `openssl rand -hex 32`) and point an assistant to `https://your-host/mcp` (Streamable
HTTP) with the header `Authorization: Bearer <token>`. With Claude Code:

```sh
claude mcp add --transport http parcelrr https://your-host/mcp --header "Authorization: Bearer <token>"
```

Tools: `parcels_today`, `list_parcels`, `get_parcel`, `add_parcel`, `update_parcel`, `remove_parcel`, `refresh`.

## Adding a carrier

Carriers live in [`server/src/carriers/index.ts`](server/src/carriers/index.ts): the links and number shapes that
identify the carrier, and the address of its tracking page. A carrier with an API also gets a tracker, a function that
takes a number and returns a status and events ([`laposte.ts`](server/src/carriers/laposte.ts) is the model). Pull
requests are welcome.

## Development

Node 26 or later.

```sh
npm install
npm run seed     # demo parcels (npm run seed fr for French)
npm run dev      # http://localhost:5192, API on 3012
npm test
```

The server is Hono on Node with the built-in SQLite; the client is React and Vite with
[Inkrr](https://github.com/nathan71370/inkrr).

## Support

Parcelrr is free and stays that way. If it is useful to you, you can buy me a coffee.

<a href="https://buymeacoffee.com/AzRoDoRzA"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me a Coffee" height="48"></a>

## Trademarks

Carrier names are the trademarks of their owners. Parcelrr is not affiliated with any of them.

## License

[MIT](LICENSE), nathan71370 and Parcelrr contributors.
