# Website subscriptions → CRM webhook

When someone pays on trace-studio.tech, the website's **server** sends the payment event to the CRM. The customer
then shows up in **Opportunities → Website subscriptions**, with their plan, price, status and payment history.
This is separate from the sales pipeline.

The CRM does not talk to the payment provider. The website already receives the provider's webhooks (for example
Stripe's). For each one it handles, it forwards **one small JSON event** to the CRM, in the format below.

## 1. Connection

| Setting | Where | Value |
|---|---|---|
| `SUBSCRIPTION_WEBHOOK_URL` | website | `https://<crm-api-host>/api/subscriptions/webhook`. Copy it from the CRM: Opportunities → Website subscriptions → **Connect website**. |
| `SUBSCRIPTION_WEBHOOK_SECRET` | website **and** CRM API (Vercel env) | The same random value, at least 32 characters, e.g. `openssl rand -hex 32`. |

* Method `POST`, `Content-Type: application/json`, header `Authorization: Bearer <SUBSCRIPTION_WEBHOOK_SECRET>`.
* Call it **server to server only**. The secret must never reach the browser.
* Body limit: 64 KB, one event per request.

## 2. When to send

| Our `type` | Send when (Stripe event, for reference) |
|---|---|
| `subscription.created` | A new subscription starts (`customer.subscription.created`, or `checkout.session.completed` for a subscription) |
| `subscription.updated` | Plan, price, status or renewal date changes (`customer.subscription.updated`) |
| `subscription.canceled` | The subscription ends (`customer.subscription.deleted`) |
| `payment.succeeded` | A charge succeeds (`invoice.paid` / `invoice.payment_succeeded`) |
| `payment.failed` | A charge fails (`invoice.payment_failed`) |

For a **one-time purchase**, send `subscription.created` with `"interval": "one_time"` and the order id as
`subscription.id`, followed by `payment.succeeded`.

## 3. Payload

```json
{
  "event_id": "evt_1QfX2b",
  "type": "subscription.created",
  "occurred_at": "2026-12-05T15:04:05Z",
  "provider": "stripe",
  "customer": {
    "id": "cus_R2x",
    "email": "pat.owner@gmail.com",
    "first_name": "Pat",
    "last_name": "Owner",
    "phone": "7015552368",
    "company_name": "Owner Bail Bonds"
  },
  "subscription": {
    "id": "sub_9Kq",
    "plan": "Pro",
    "amount_cents": 29900,
    "currency": "usd",
    "interval": "month",
    "status": "active",
    "started_at": "2026-12-05T15:04:00Z",
    "current_period_end": "2027-01-05T15:04:00Z"
  }
}
```

Payment events add a `payment` object:

```json
"payment": { "amount_cents": 29900, "paid_at": "2027-01-05T15:05:00Z", "failure_reason": "card_declined" }
```

| Field | Required | Notes |
|---|---|---|
| `event_id` | yes | Unique per event. The provider's event id is ideal. A repeat is accepted and ignored, so **retries are safe**. |
| `type` | yes | One of the five types above. |
| `occurred_at` | yes | ISO 8601. Used to ignore stale events that arrive out of order. |
| `provider` | no | Default `stripe`. |
| `test` | no | `true` = validate the payload and answer, but store nothing. Use it while building. |
| `backfill` | no | `true` = a one-off import of past events. Stored and applied as usual (Won, campaigns stopped, history), but no bell notifications. |
| `customer.email` | yes | How the CRM matches the person. An existing prospect with this email is reused. |
| `customer.id`, `first_name`, `last_name` (or `name`), `phone`, `company_name`, `website` | no | Send what you have. Empty CRM fields are filled in, existing ones are never overwritten. |
| `subscription.id` | yes | The provider's subscription id (or order id for one-time). Must be the same on every event for that subscription. |
| `subscription.plan`, `amount_cents`, `currency`, `interval` | recommended | `amount_cents` is the price per interval, in cents. `interval`: `day`, `week`, `month`, `year`, `one_time`. |
| `subscription.status` | recommended | `active`, `trialing`, `past_due`, `unpaid`, `incomplete`, `paused`, `canceled` (Stripe's names are accepted as-is). |
| `subscription.started_at`, `current_period_end`, `cancel_at_period_end`, `canceled_at` | no | Shown in the CRM. |
| `payment.amount_cents` | yes for `payment.*` | Amount charged, in cents. |
| `payment.paid_at`, `payment.failure_reason` | no | |

**Never send card numbers, bank details or other payment-method data.** Anything not listed above is ignored.

## 4. Responses

| Status | Meaning | Website should |
|---|---|---|
| `200 {"ok": true, "duplicate": false, "subscription_id": "…", "contact_id": "…", "created": true}` | Stored | done |
| `200 {"ok": true, "duplicate": true, …}` | Already had this `event_id` | done |
| `200 {"ok": true, "test": true, "stored": false}` | Test event was valid | done |
| `401` | Wrong or missing secret | fix the configuration, don't retry |
| `422 {"detail": "Invalid event: customer.email: …"}` | Bad payload. `detail` says which field | fix the payload, don't retry |
| `503` | CRM secret not configured yet | retry later |
| `500` | Temporary error | retry with backoff |

## 5. What the CRM does with it

* **New subscriber:** the person is created (or matched by email) and marked as a client (lead status *Won*).
  **Every running campaign stops emailing them.** Admins, and the person's opportunity owner if they have one,
  get a bell notification.
* **Payment failed:** the status becomes *Past due* and the same people are notified.
* **Canceled:** the status becomes *Canceled* and the same people are notified.
* Every event appears in the subscription's payment history and in the person's History tab.
* An admin can remove a test subscription from its panel. The person and their history stay.

## 6. Quick test

```bash
curl -X POST "$SUBSCRIPTION_WEBHOOK_URL" \
  -H "Authorization: Bearer $SUBSCRIPTION_WEBHOOK_SECRET" -H "Content-Type: application/json" \
  -d '{"event_id":"test-1","type":"subscription.created","occurred_at":"2026-12-05T15:04:05Z","test":true,
       "customer":{"email":"you@example.com"},"subscription":{"id":"sub_test","plan":"Pro","amount_cents":29900,"interval":"month"}}'
```
