# Luxify launch pricing proposal

**The planned launch quote is 800 LUX credits per delivered 1080p clip.** That uses $38.40 in Growth pack credits or $36.00 in Studio pack credits. The model estimates **$15.91 contribution per Growth-pack delivery (41.4%)** and **$13.70 per Studio-pack delivery (38.1%)**. The Studio volume discount trades some margin for the larger purchase.

## What the pilot cost

On December 15, 2026, HeyGen charged **$17.67** for the successful 8.081-second 1080p clip. It also charged **$17.67** for an earlier clip that Video OS could not deliver because of a media download setting. Video OS released the failed clip's LUX reservation. Those two generated clips cost **$35.34** for one delivery across that part of the pilot. A later request rejected for insufficient HeyGen funds incurred zero provider charge. The delivery setting was corrected before the successful run. [HeyGen request logs](https://developers.heygen.com/docs/request-logs)

HeyGen publishes $17.67 per generated 1080p Cinematic Avatar video. Price Luxify by clip while that provider rate applies. The staging pilot quoted 550 LUX credits for its 1080p clips. [HeyGen API pricing](https://help.heygen.com/en/articles/10060327-heygen-api-pricing-credits-explained)

## Cost model

- **Credit revenue.** Growth is $48 for 1,000 credits. The revised Studio price is $90 for 2,000. Studio saves $6 over two Growth packs and yields $0.045 per credit before fees or discounts. [Video OS credit packages](pricing.md#credit-packages)
- **Checkout fees.** Stripe's published U.S. domestic card rate is 2.9% plus $0.30 per transaction. The resulting fee is $1.692 on a Growth pack and $2.91 on a Studio pack. Allocate each fee across the credits purchased. [Stripe pricing](https://stripe.com/pricing)
- **Paid delivery failures.** Assume 10% of provider-charged attempts fail delivery and the provider keeps the charge. Expected provider cost per delivery is $17.67 ÷ 0.90, or $19.63. Replace the 10% assumption with measured results as the pilot grows.
- **Other variable costs.** Reserve $1.50 per delivered clip for finishing, storage, delivery, and support. This is a planning allowance. Contribution below is before fixed overhead and taxes.

| Quote at the Studio pack rate | Allocated pack revenue | Allocated checkout fee | Contribution per delivery | Contribution margin |
| --- | ---: | ---: | ---: | ---: |
| 550 credits | $24.75 | $0.80 | $2.82 | 11.4% |
| 650 credits | $29.25 | $0.95 | $7.17 | 24.5% |
| 750 credits | $33.75 | $1.09 | $11.53 | 34.1% |
| **800 credits** | **$36.00** | **$1.16** | **$13.70** | **38.1%** |
| 850 credits | $38.25 | $1.24 | $15.88 | 41.5% |

With these assumptions, a 40% contribution target on Studio credits starts at 828 whole credits. At the planned 800 credits and a 20% paid delivery failure rate, Studio contribution falls to $11.25, or 31.2%. At one paid failure per delivery, it becomes a $2.00 loss. The 10% planning allowance is a model input pending more paid-delivery data.

Track paid generation attempts, refunds, delivered clips, realized pack proceeds, and actual finishing and support costs. Recalculate when the vendor rate, delivery failure rate, or effective credit price changes. Model discounts against the lower effective credit price before offering them.

## Checkout and launch

At 800 credits, a new customer with zero credits could cover one clip with the approved $48 Growth pack and have 200 credits left. The $38.40 figure is the share of that pack used by the clip. The Starter pack contains 500 credits.

Checkout is unavailable. Verify the Stripe account, price configuration, fulfillment, and reconciliation before enabling purchases. The production owner canary settled an 800-credit quote. Confirm the configured `VIDEO_OS_LUXIFY_1080P_LUX_CREDITS` value and the delivered-clip and ledger checks for each later release. [Customer movie guide](luxify-movie-guide.md)
