import Stripe from 'stripe';
import { CREDIT_PACKAGES, matchesCreditPackagePrice } from '../lib/video-os-credit-packages.js';

async function main() {
  const apiKey = String(process.env.STRIPE_SECRET_KEY || '').trim();

  if (!apiKey) {
    console.error('----------------------------------------------------------------');
    console.error('ERROR: STRIPE_SECRET_KEY environment variable is not set.');
    console.error('Please run:');
    console.error('  $env:STRIPE_SECRET_KEY="sk_live_..." (or sk_test_...)');
    console.error('  node tools/setup-stripe-products.mjs');
    console.error('----------------------------------------------------------------');
    process.exit(1);
  }

  const isLive = apiKey.startsWith('sk_live_') || apiKey.startsWith('rk_live_');
  console.log(`[stripe-setup] Initializing Stripe client (${isLive ? 'LIVE' : 'TEST'} mode)...`);

  // The secret key determines the target Stripe account. Do not print account
  // identifiers here: setup logs can be retained by CI or terminal capture.
  const stripe = new Stripe(apiKey);

  const priceResults = {};

  for (const pack of CREDIT_PACKAGES) {
    const credits = pack.credits.toLocaleString('en-US');
    const name = `LUX Video OS - ${pack.name} Pack (${credits} Credits)`;
    console.log(`\n[stripe-setup] Processing ${name}...`);

    // 1. Search for existing product with matching metadata
    const products = await stripe.products.search({
      query: `metadata['packageId']:'${pack.packageId}' AND active:'true'`,
    }).catch(async () => {
      // Fallback to list search if search index is not yet populated
      const list = await stripe.products.list({ limit: 50, active: true });
      return { data: list.data.filter((p) => p.metadata?.packageId === pack.packageId || p.name === name) };
    });

    let product = products.data?.[0];
    if (!product) {
      console.log(`  Creating new product for ${pack.packageId}...`);
      product = await stripe.products.create({
        name,
        description: `${credits} LUX credits for Video OS. Studio shows the credit price for each render.`,
        metadata: {
          packageId: pack.packageId,
          credits: String(pack.credits),
          platform: 'lux-video-os',
        },
      });
      console.log(`  Created Product ID: ${product.id}`);
    } else {
      console.log(`  Found existing Product ID: ${product.id}`);
    }

    // 2. Search for existing matching price
    const existingPrices = await stripe.prices.list({
      product: product.id,
      active: true,
      currency: 'usd',
    });

    let price = existingPrices.data.find(p => matchesCreditPackagePrice(p, pack));

    if (!price) {
      console.log(`  Creating one-time Price of $${(pack.amountCents / 100).toFixed(2)} USD...`);
      price = await stripe.prices.create({
        product: product.id,
        unit_amount: pack.amountCents,
        currency: 'usd',
        metadata: {
          packageId: pack.packageId,
          credits: String(pack.credits),
        },
      });
      console.log(`  Created Price ID: ${price.id}`);
    } else {
      console.log(`  Found existing Price ID: ${price.id}`);
    }

    priceResults[`STRIPE_PRICE_ID_${pack.credits}`] = price.id;
  }

  console.log('\n================================================================');
  console.log('                 STRIPE CONFIGURATION SUMMARY                    ');
  console.log('================================================================');
  console.log(`Use these settings for the ${isLive ? 'approved live deployment' : 'Stripe test environment'}:`);
  console.log('----------------------------------------------------------------');
  console.log(`STRIPE_PRICE_ID_500=${priceResults.STRIPE_PRICE_ID_500}`);
  console.log(`STRIPE_PRICE_ID_1000=${priceResults.STRIPE_PRICE_ID_1000}`);
  console.log(`STRIPE_PRICE_ID_2000=${priceResults.STRIPE_PRICE_ID_2000}`);
  console.log(`STRIPE_EXPECT_LIVEMODE=${isLive ? 'true' : 'false'}`);
  console.log(`VIDEO_OS_BILLING_ENABLED=true`);
  console.log('----------------------------------------------------------------');
  console.log('Webhook Endpoint to configure in Stripe Dashboard:');
  console.log('  URL: https://lux-video-os.vercel.app/api/video-os-lite/stripe-webhook');
  console.log('  Events to listen to: checkout.session.completed');
  console.log('  Signing secret from webhook will become: STRIPE_WEBHOOK_SECRET=whsec_...');
  console.log('================================================================\n');
}

main().catch((err) => {
  console.error('[stripe-setup] Failed:', err);
  process.exit(1);
});
