# Functional Growth Wallet ticket pilot on dev

This release starts from the verified current production source: API `6952cbe`, dashboard `93e0d32`. Before applying the feature, dev was deployed with identical source trees and the exact serving production API image. Existing dev secrets/data remain separate. The previous dev history is preserved in Git.

## Active dev behavior

- Authenticated organiser owners use `/growth-wallet`. `/growth-wallet-preview` remains the explicitly fictional design reference.
- Dev policy `dev-paid-tickets-v1`: 10 points per paid, issued ticket; 60-second test hold. Policy effective time is persisted once. No retrospective awards for pre-policy sales.
- The committed ticket sale is the durable processing source, covering cash/terminal sales and every asynchronous payment rail without changing their finalisers. Only completed/refunded sales created after the policy start are considered. Pending or failed attempts cannot earn.
- Free tickets, reseller allocations and wristband batches are excluded. Mixed baskets reward only paid tickets. Partial refunds reverse the affected points; event cancellation reverses remaining points.
- New/changed sales and due clearing records remain candidates until their source revision and reward changes commit together. Processing failures persist separately, remain visible, retry after backoff and block redemption.
- Cloud Scheduler `carrot-growth-wallet-dev-reconcile` calls `/internal/growth-wallet/reconcile` every minute with the existing dev service key and system context. No browser traffic is required. The UI also offers Sync ticket rewards.
- All earning, reversal, reservation, release and fulfilment writes serialise through the same account transaction. Journal postings balance to zero and cannot be edited/deleted through the model. Unique operation and source keys prevent replay.
- Available points can become a visible shortfall after already-used rewards are refunded. Further requests and fulfilment are blocked. Cancelling unfulfilled requests releases points. No ticket payout or attendee cashless account is debited.
- Dashboard reads reconcile each projected bucket to its journal. Mismatches return a visible error instead of a fabricated/default balance.
- Audience data is aggregated. Registered buyers are distinct canonical buyer IDs. Guest sales are transactions, never claimed as distinct people. Currency spend is reported separately, without conversions.
- Reward catalogue costs are server-authoritative. Requests require an owned published/ongoing event and a UUID idempotency key; reuse with changed content is rejected. Network retries reuse the same key.
- Requests remain reserved until cancelled by their owner or fulfilled by a current platform administrator with an explicit completion reference. The pilot does not automatically send promotions, book suppliers, move money or create currency credits.

## Current scope

Ticket points and the persistent journal are functional. Originator acquisition, three-way referral pools, ecosystem service rewards, currency credits, expiry, tier multipliers and Preferred/Exclusive contracts are not active. The UI says so. The existing buyer Share & Earn programme remains independent.

This uses Carrot's actual verified `carrot-tickets-dev` MongoDB deployment and transactions. No datastore replacement or production migration is part of the release. `NODE_ENV=production` always disables this pilot, even if `GROWTH_REWARDS_ENABLED=true` is accidentally set. Models disable automatic collection/index creation; explicit initialisation runs only for the enabled dev/test programme and a dev/test database.

## Authenticated APIs

Owner-only, with owner resolved from the verified session:

- `GET /api/tickets/growth-wallet`: policy, reconciled balances, source metrics, audience aggregates, catalogue, eligible own events, latest 50 redemption requests and processing issues.
- `POST /api/tickets/growth-wallet/sync`: bounded source reconciliation (100 candidates). The response reports failed work; the dashboard shows persisted issues/backlog.
- `GET /api/tickets/growth-wallet/activity`: stable pagination, kind/search/date filters; dates are UTC.
- `GET /api/tickets/growth-wallet/activity/export`: identical filters, all matching rows up to 10,000, then explicit refusal to narrow the range.
- `POST /api/tickets/growth-wallet/redemptions`: `offerId`, `eventId`, reviewed `points`, UUID `requestKey`.
- `POST /api/tickets/growth-wallet/redemptions/:id/cancel`.
- `POST /api/tickets/growth-wallet/owners/:vendorId/redemptions/:id/fulfil`: platform administrator only, body `reference` (10–200 characters).

Restricted staff, buyers and viewer sessions cannot use organiser reward access. Owner identity/beneficiary is never accepted from an owner request body. Existing authentication/session-revocation checks apply.

## Dev operations

`cloudbuild-dev.yaml` updates only `carrot-tickets-api-dev` and adds the enable flag with `--update-env-vars`. Existing env/secrets are preserved. No new secret binding is required. `scripts/configure-growth-dev-scheduler.py` validates the target's dev environment and uses the actual dev service-key binding; updates preserve other job headers.

The synthetic dataset generator `src/scripts/seedGrowthWalletDev.ts` accepts only an explicit `carrot-tickets-dev` URI, development mode and enabled pilot. It creates labelled test organisers/events, synthetic registered buyers, guest sales, complimentary tickets, mixed baskets, two currencies and a partial refund through actual ticket services. It copies no live customer record, contact or payment credential. It refuses to reset any existing fixture account credential. Its private receipt belongs under `/private/tmp` with mode 0600 and must not be committed.

## Verification and promotion

Replica-set integration and authenticated route tests cover earning/clearing, repeated work, concurrency, partial refunds, excluded activity, incomplete fulfilment, atomic rollback/recovery, cancellation, refund-after-redemption debt, owner isolation, price/key tampering, filtered exports, production disablement and journal reconciliation. UI checks cover server failure, request review, idempotent retry and blocked processing/debt states.

Before promotion: approve production rates/funding/hold rules, replace the dev-only policy activation boundary intentionally, reconcile a shadow run and obtain business acceptance. Check the final source diff against the then-current production branch and repeat a dev deployment with production-like data. Do not promote unrelated historical dev differences or dev fixture credentials.

## v2 update

The remaining wallet flows are now implemented in the v2 development programme. The v1-only scope above describes the first release. See `growth-wallet-v2-dev.md` for the current rates, attribution/credit rules, source integration boundaries and explicit dev metadata migration.
