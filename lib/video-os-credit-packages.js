export const CREDIT_PACKAGES = Object.freeze([
  Object.freeze({ quantity: 1, packageId: 'credits_500', name: 'Starter', credits: 500, amountCents: 3000 }),
  Object.freeze({ quantity: 2, packageId: 'credits_1000', name: 'Growth', credits: 1000, amountCents: 4800 }),
  Object.freeze({ quantity: 4, packageId: 'credits_2000', name: 'Studio', credits: 2000, amountCents: 9000 }),
]);

export const PACKAGE_CREDITS = Object.freeze(Object.fromEntries(
  CREDIT_PACKAGES.map(pack => [pack.packageId, pack.credits]),
));

export function creditPackageForQuantity(quantity) {
  const requested = Number(quantity);
  return CREDIT_PACKAGES.find(pack => pack.quantity === requested) ?? CREDIT_PACKAGES[0];
}

export function matchesCreditPackagePrice(price, pack) {
  return price?.active === true
    && price.currency === 'usd'
    && price.type === 'one_time'
    && price.billing_scheme === 'per_unit'
    && price.unit_amount === pack.amountCents
    && !price.custom_unit_amount
    && !price.transform_quantity;
}
