# JT-Calls

An in-browser **softphone** for your Twilio number. Talk through your computer (or phone browser) — no extra hardware, no forwarding to a mobile.

- **Outbound:** type a number, hit Call. It dials out showing your Twilio number as caller ID.
- **Inbound:** calls to your Twilio number ring *inside the app* — accept/decline right there.
- **Call history:** every call (in/out/missed) logged with time and duration — Recents tab, live-updating.
- **Missed calls:** red entries, unread badge, desktop notifications, and callers hear a configurable message.
- **Tap to redial** any entry in Recents.
- **Missive (optional):** missed calls create a conversation in your team inbox — see below.

## What you need from Twilio (one-time)

All in [console.twilio.com](https://console.twilio.com):

1. **API Key + Secret** — Account → **API keys & tokens** → **Create API key** (Standard).
   Copy the **SID** (`SK…`) and the **Secret** — the secret is shown **only once**.
2. **TwiML App** — Voice → **TwiML** → **TwiML Apps** → **Create**.
   Give it any name; leave the Voice URL blank for now (you'll set it in step 4). Copy its **SID** (`AP…`).
3. Your **Account SID** (`AC…`) and **Twilio number** — already filled into `.env` for you.

Put the API Key, Secret, and TwiML App SID into `.env` (the three `TODO` lines).

## Run it

```bash
npm install
npm start
```

Open **http://localhost:3000**. The status dot goes green ("ready") once registered. Your browser will ask for **microphone** permission — allow it.

> Outbound calls need Twilio to reach your server (that's how the softphone gets its TwiML). So even for outbound, do the ngrok step below.

## Make Twilio reach your server (required for both directions)

Twilio talks to your server over the internet, so expose it with [ngrok](https://ngrok.com/download):

```bash
ngrok http 3000
```

Copy the `https://…ngrok…` URL, then point **two** things at `<that-url>/voice`:

1. **TwiML App** (from step 2) → **Voice → Request URL** → `https://YOUR-NGROK-URL/voice` (HTTP POST).
   *This handles outbound calls.*
2. **Your phone number** → Phone Numbers → Active numbers → your number → **Voice → "A call comes in"** → Webhook → `https://YOUR-NGROK-URL/voice` (HTTP POST).
   *This handles inbound calls.*

Save both. Now:
- Type a number in the app → **Call** → it rings out.
- Call your Twilio number from another phone → it rings in the app.

> A free ngrok URL changes each restart — re-paste it in both places when it does. For a permanent URL, deploy the server (Railway / Render / Fly.io) and use its fixed HTTPS URL.

## Files

| Part | File |
|---|---|
| Server: `/token` + `/voice` webhook | `server.js` |
| Softphone UI (Twilio Voice SDK) | `public/index.html` |
| Config | `.env` |

## How it works

- `/token` mints a short-lived Access Token so the browser can register as a Voice **client** (`CLIENT_IDENTITY`).
- `/voice` is one webhook used both ways: if the call comes **from** the browser client it `<Dial>`s the PSTN number (with your Twilio caller ID); otherwise it's an inbound PSTN call and it `<Dial>`s the browser client.

## Missive integration

Missed calls can post straight into [Missive](https://missiveapp.com) as a conversation per caller, with a notification for the team:

1. In Missive: **Settings → API → Create a new token**.
2. Put it in `.env`: `MISSIVE_API_TOKEN=...`
3. Restart the app. Missed calls now appear in Missive within seconds.

Each caller gets one ongoing conversation (`Calls · +61…`), so repeat missed calls stack up in the same thread — assign it, comment on it, close it like any Missive conversation.

## Hosting it (always-on, password-protected)

Running on your Mac means the app is only up while your terminal is. To have it always reachable — and to load it inside Missive — deploy it. It's a plain Node app with a Dockerfile.

**Access model:**
- **From your Mac** (localhost) — no password, works as before.
- **From the internet** — you hit a `🔒 Password` screen (`/login`); a correct password sets a 30-day session cookie.
- **Twilio webhooks** stay public but are gated by `WEBHOOK_SECRET` — the console URLs become `https://<host>/voice?key=<secret>`.

**Deploy (Railway shown; Render/Fly are similar):**

1. Push this folder to a private GitHub repo (`.env` is gitignored — your secrets don't get pushed).
2. On [railway.app](https://railway.app): **New Project → Deploy from GitHub repo**.
3. Add a **Volume** mounted at `/data` (so call history + settings survive restarts).
4. Set environment variables (copy from your `.env`), plus:
   - `DATA_DIR=/data`
   - `SESSION_SECRET=` a long random string (keeps you logged in across deploys)
   - keep `APP_PASSWORD` and `WEBHOOK_SECRET`
5. Deploy. Railway gives you a permanent `https://…up.railway.app` URL.
6. In the Twilio console, repoint **both** the TwiML App Voice URL and the number's "A call comes in" webhook to:
   `https://<your-app>.up.railway.app/voice?key=<WEBHOOK_SECRET>`

Now it's always on, no ngrok, permanent URL — and ready to embed in Missive.

## Missive sidebar dialer

Adds a JT-Calls panel inside Missive: open a conversation and it shows that contact's phone number, your call history with them, and a Call button.

**Set it up** — in Missive: **Settings → Integrations → Custom integration → Add**
- **Name:** JT-Calls
- **iFrame URL:** `https://<your-app>/missive?key=<panel key>`

The panel key is printed in the server's startup logs (`Missive panel iFrame URL: …`). No login needed — a cross-site iframe often can't use cookies at all (Safari blocks third-party cookies), so the panel authenticates with this key instead. It changes if you change `APP_PASSWORD` or `SESSION_SECRET`.

On macOS the first call will ask for microphone access (Missive requests it via `setPermissions`); grant it and reload the integration once.

**What it does:** follows your conversation selection (`change:conversations`), pulls the contact's number (`getPhoneNumbers`), and registers a "Call with JT-Calls" action on phone numbers anywhere in Missive. Incoming calls also ring in the panel.

## Notes

- **Mic needs a secure context.** `http://localhost` counts as secure, so local dev is fine. If you host it, use **HTTPS**.
- **Billing:** outbound is one PSTN leg; inbound is the incoming leg plus the client leg. Check AU voice rates in your console.
- **Security:** for production set `VALIDATE_TWILIO=true` and add `TWILIO_AUTH_TOKEN` so only Twilio can hit `/voice`.
