# Stripe Production Setup Guide

Target Account: `acct_1CW7vBJL3SekJtVV`  
Platform: LUX Video OS (`https://lux-video-os.vercel.app`)

---

## 1. Credit Pricing Model & Packages

LUX Video OS offers the approved one-time credit packages on the Pricing page.

| Package | Credits | Price (USD) | Effective rate |
|---|---|---|---|
| **Starter** | 500 | $30.00 | $0.060/credit |
| **Growth** | 1,000 | $48.00 | $0.048/credit |
| **Studio** | 2,000 | $90.00 | $0.045/credit |

---

## 2. Automated Product & Price Provisioning

Verify the catalog in Stripe test mode before enabling checkout.

```powershell
# Load the Stripe test key into the shell.
$env:STRIPE_SECRET_KEY = "sk_test_..."

# Run the provisioning script
node tools/setup-stripe-products.mjs
```

The script reuses matching products and prices and outputs the Price IDs for the authenticated Stripe account. Use the IDs with a webhook from the same Stripe mode. Checkout checks each Price against the approved package amount, currency, payment type and mode before creating a session.

---

## 3. Stripe Webhook Configuration

1. In your **Stripe Dashboard** (for account `acct_1CW7vBJL3SekJtVV`), navigate to **Developers > Webhooks** (`https://dashboard.stripe.com/webhooks`).
2. Click **Add endpoint**.
3. **Endpoint URL**:
   ```
   https://lux-video-os.vercel.app/api/video-os-lite/stripe-webhook
   ```
4. **Events to listen to**:
   Select: `checkout.session.completed`
5. Click **Add endpoint**.
6. Under **Signing secret**, click **Reveal secret** and copy the `whsec_...` value.

---

## 4. Required Production Environment Variables

Add these variables to **Vercel Production** (`vercel env add` or via Vercel Project Settings > Environment Variables):

| Variable Name | Example Value | Description |
|---|---|---|
| `STRIPE_SECRET_KEY` | `sk_live_...` | Live Secret Key for `acct_1CW7vBJL3SekJtVV` |
| `STRIPE_WEBHOOK_SECRET` | `whsec_...` | Signing secret from Webhook endpoint |
| `STRIPE_EXPECT_LIVEMODE` | `true` | `true` for Live mode, `false` for Test mode |
| `STRIPE_PRICE_ID_500` | `price_...` | 500 Credits ($30) Price ID |
| `STRIPE_PRICE_ID_1000` | `price_...` | 1,000 Credits ($48) Price ID |
| `STRIPE_PRICE_ID_2000` | `price_...` | 2,000 Credits ($90) Price ID |
| `VIDEO_OS_BILLING_ENABLED` | `true` | Enables customer-facing Checkout and webhooks |

---

## 5. Security & Verification Mechanics

The webhook handler (`api/video-os-lite/stripe-webhook-v2.js`) enforces:
1. **Raw Payload HMAC Verification**: Cryptographically validates Stripe signature header before parsing.
2. **Economic Package Verification**: Re-retrieves session from Stripe API to verify price ID, single quantity, and `payment_status: 'paid'`.
3. **Account Binding Integrity**: Enforces `client_reference_id === session.metadata.accountId`.
4. **Idempotency & Replay Protection**: Stores SHA-256 payload digest and Stripe Event ID in `stripe_events` table with transactional debit/credit locks.
