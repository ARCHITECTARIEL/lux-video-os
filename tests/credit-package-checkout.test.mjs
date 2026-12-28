import assert from 'node:assert/strict';
import test from 'node:test';

import { createCheckoutHandler } from '../api/video-os-lite/checkout-v2.js';
import { makeSession } from '../lib/video-os-account.js';
import { CREDIT_PACKAGES } from '../lib/video-os-credit-packages.js';

function checkoutFixture(t, { priceOverrides = {} } = {}) {
  const env = {
    VIDEO_OS_BILLING_ENABLED: 'true',
    VIDEO_OS_PUBLIC_ORIGIN: 'https://video.example',
    VIDEO_OS_SESSION_SECRET: 'fixture-session-secret-for-credit-package-checkout',
    STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_EXPECT_LIVEMODE: 'false',
    ...Object.fromEntries(CREDIT_PACKAGES.map(pack => [`STRIPE_PRICE_ID_${pack.credits}`, `price_test_${pack.credits}`])),
  };
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const calls = { prices: [], buyers: [], checkout: [] };
  const handler = createCheckoutHandler({
    ensureBuyer: async account => { calls.buyers.push(account); },
    createStripe: () => ({
      prices: {
        async retrieve(id) {
          calls.prices.push(id);
          const pack = CREDIT_PACKAGES.find(p => `price_test_${p.credits}` === id);
          return { id, active: true, currency: 'usd', type: 'one_time', billing_scheme: 'per_unit', livemode: false, unit_amount: pack.amountCents, ...priceOverrides };
        },
      },
      checkout: {
        sessions: {
          async create(body) {
            calls.checkout.push(body);
            return { id: 'cs_test_fixture', url: 'https://checkout.stripe.example/test' };
          },
        },
      },
    }),
  });

  async function start(quantity) {
    const req = {
      method: 'POST', url: '/api/video-os-lite/checkout',
      headers: { 'content-type': 'application/json', cookie: `vos_session=${makeSession('fixture-buyer', 'buyer@example.test')}` },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ quantity })); },
    };
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await handler(req, res);
    return res;
  }
  return { calls, start };
}

test('checkout verifies the approved one-time price before creating a session for each pack', async t => {
  const { calls, start } = checkoutFixture(t);
  for (const [index, pack] of CREDIT_PACKAGES.entries()) {
    const response = await start(pack.quantity);
    assert.equal(response.statusCode, 200);
    assert.equal(calls.prices[index], `price_test_${pack.credits}`);
    assert.equal(calls.buyers[index].accountId, 'fixture-buyer');
    assert.equal(calls.checkout[index].mode, 'payment');
    assert.deepEqual(calls.checkout[index].line_items, [{ price: `price_test_${pack.credits}`, quantity: 1 }]);
    assert.equal(calls.checkout[index].metadata.packageId, pack.packageId);
  }
});

test('checkout refuses a mismatched Stripe amount or mode before any checkout or account write', async t => {
  const mismatches = [
    { label: 'superseded $96 Studio price', quantity: 4, priceOverrides: { unit_amount: 9600 } },
    { label: 'mode mismatch', quantity: 2, priceOverrides: { livemode: true } },
  ];
  for (const { label, quantity, priceOverrides } of mismatches) {
    await t.test(label, async st => {
      const { calls, start } = checkoutFixture(st, { priceOverrides });
      const response = await start(quantity);
      assert.equal(response.statusCode, 503);
      assert.equal(response.body.code, 'package_price_mismatch');
      assert.deepEqual(calls.buyers, []);
      assert.deepEqual(calls.checkout, []);
    });
  }
});
