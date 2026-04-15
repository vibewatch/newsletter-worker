# Newsletter Worker

Email subscription service for [AI Pulse Daily](https://genisisiq.com) — Cloudflare Workers + D1 + Brevo.

## Setup

### 1. Create D1 database

```sh
npx wrangler d1 create newsletter-db
```

Copy the `database_id` from the output and update `wrangler.toml`.

### 2. Initialize schema

```sh
npm run db:init        # remote
npm run db:init:local  # local dev
```

### 3. Set secrets

```sh
npx wrangler secret put BREVO_API_KEY    # Brevo transactional email API key
npx wrangler secret put SEND_API_KEY     # Secret key for POST /api/send (set same in GitHub repo secrets)
```

### 4. Configure Brevo sender domain

In Brevo dashboard → Settings → Senders & IPs → Domains → add `genisisiq.com` and configure the required DNS records (SPF, DKIM).

### 5. DNS

Add a CNAME record for `newsletter.genisisiq.com` pointing to your Worker's `*.workers.dev` subdomain, or use Cloudflare Workers custom domains.

### 6. Deploy

```sh
npm run deploy
```

## Local development

```sh
npm run db:init:local  # first time only
npm run dev
```

## API

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/subscribe` | — | Submit email for double opt-in |
| GET | `/api/confirm?token=` | — | Confirm subscription |
| GET | `/api/unsubscribe?token=` | — | One-click unsubscribe |
| POST | `/api/send` | Bearer token | Send newsletter to all active subscribers |

### POST /api/send

```sh
curl -X POST https://newsletter.genisisiq.com/api/send \
  -H "Authorization: Bearer YOUR_SEND_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"subject": "New report", "html_body": "<h1>Hello</h1><p>Check out...</p>"}'
```

Use `{{UNSUBSCRIBE_URL}}` in `html_body` — it will be replaced with each subscriber's personal unsubscribe link.

## GitHub Actions secrets

Set these in the **website** repo:

- `NEWSLETTER_WORKER_URL` — e.g. `https://newsletter.genisisiq.com`
- `NEWSLETTER_SEND_KEY` — same value as `SEND_API_KEY` secret in Cloudflare
