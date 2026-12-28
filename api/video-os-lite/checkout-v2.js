import Stripe from 'stripe';
import { ensureAccount } from '../../db/repositories.js';
import { DEFAULT_TRIAL_CREDITS, handleOptions, readJson, send, sessionFromRequest } from '../../lib/video-os-account.js';
import { featureEnabled, publicOrigin } from '../../lib/video-os-security.js';
import { blockForDiagnosticMaintenance } from '../../lib/diagnostic-maintenance-gate.js';
import { creditPackageForQuantity, matchesCreditPackagePrice } from '../../lib/video-os-credit-packages.js';

export function createCheckoutHandler({ createStripe = key => new Stripe(key), ensureBuyer = ensureAccount } = {}) {
  return async function checkoutHandler(req, res) {
    if (blockForDiagnosticMaintenance(req, res)) return;
    if (handleOptions(req, res)) return;
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'Use POST to start checkout.' });
    try {
      const session = sessionFromRequest(req);
      if (!featureEnabled('VIDEO_OS_BILLING_ENABLED')) return send(res, 503, { ok: false, code: 'billing_disabled', error: 'Checkout is temporarily unavailable.' });
      const body = await readJson(req, 20_000);
      const pack = creditPackageForQuantity(body.quantity);
      const priceId = String(process.env[`STRIPE_PRICE_ID_${pack.credits}`] || '').trim();
      const secret = String(process.env.STRIPE_SECRET_KEY || '').trim();
      const mode = String(process.env.STRIPE_EXPECT_LIVEMODE || '').trim().toLowerCase();
      if (!secret || !priceId || !['true', 'false'].includes(mode)) {
        return send(res, 503, { ok: false, code: 'billing_unconfigured', error: 'Stripe package configuration is incomplete.' });
      }

      const stripe = createStripe(secret);
      let price;
      try { price = await stripe.prices.retrieve(priceId); }
      catch { return send(res, 503, { ok: false, code: 'package_price_unavailable', error: 'The package price could not be verified.' }); }
      if (price?.id !== priceId || !matchesCreditPackagePrice(price, pack) || price.livemode !== (mode === 'true')) {
        return send(res, 503, { ok: false, code: 'package_price_mismatch', error: 'The package price could not be verified.' });
      }

      const origin = publicOrigin();
      await ensureBuyer({ accountId: session.accountId, email: session.email, name: session.email || 'Video OS Account', initialCredits: DEFAULT_TRIAL_CREDITS });
      const checkout = await stripe.checkout.sessions.create({
        mode: 'payment',
        client_reference_id: session.accountId,
        success_url: `${origin}/?checkout=success`,
        cancel_url: `${origin}/?checkout=cancelled`,
        line_items: [{ price: priceId, quantity: 1 }],
        metadata: { accountId: session.accountId, packageId: pack.packageId, policyVersion: '2026-07-p0' },
        allow_promotion_codes: true,
      });
      return send(res, 200, { ok: true, url: checkout.url, sessionId: checkout.id });
    } catch (error) {
      return send(res, error.statusCode || 400, { ok: false, error: error.message || 'Checkout failed.' });
    }
  };
}

export default createCheckoutHandler();
