# Growth Wallet v2 — dev programme

This extends the ticket pilot with organiser invitations, originator/current-event/current-referrer allocations, restricted credits, earned levels, optional partnership review and dev staff fulfilment. These rates are proposed test economics. Production mode disables the entire programme, including public invitation endpoints. No production binding, database or serving deployment is changed.

## Rules

- Base ticket award: 10 points per paid issued ticket, with the current points multiplier snapshotted on first processing. Fractional points are rounded down per sale. Refunds use the snapshot and remaining eligible ticket count, never today's multiplier.
- Starter 0 tickets / 1×; Silver 1,000 / 1.25×; Gold 5,000 / 1.5×; Platinum 10,000 / 2×. Counts exclude free, allocation and refunded tickets. A downgrade affects new awards. Milestone marketing credit is one-time: 1,000 / 3,500 / 7,500 units in the qualifying event currency; falling below the threshold reverses the original benefit without allowing repeated claims.
- Silver/Gold/Platinum discount the nominal 10-unit dev cashless credit service request by 10% / 25% / 50%. This does not change production cashless fees or ticket payout timing.
- A Preferred application needs dev staff review and gives a prospective 1.75× points multiplier; Exclusive gives 2×. The greater of earned and approved partnership multipliers applies. A test approval is not a commercial contract or an exclusivity commitment.
- Accepted invitations are captured for canonical, authenticated buyers. New OTP-verified signup and immutable originator attribution commit in the same transaction. Existing buyers get a current referral touch; no owner can submit a buyer ID to claim an introduction. Self-referrals are rejected. Owners can disable their links.
- Originator term: 180 days. Latest accepted referral: 28 days before the transaction. Service event influence: 7 days before event start through 3 days after event end. Tickets directly activate their event even when sold earlier. No user belongs to an organiser.
- Shared credit pool: 20% of the recorded test margin, capped at 100 currency units per source transaction. Ticket sources use their recorded booking-fee snapshot as a dev funding proxy; this is not an audited retained margin after payment costs. Dev staff settlement records require an explicit retained-margin amount and evidence.
- Allocation: originator 20%, current event 60%, current referrer 20%. Missing originator/referrer shares go to an eligible event. Without an eligible event, its shares stay with the programme. Matching organiser roles coalesce into one grant. Integer allocation and reversals never overpay the pool; rounding residue stays with the programme.
- Ticket pools issue ticket-fee credit, transport cashless credit, supplier supplier credit, and accommodation/experience/restaurant marketing credit. Each service/currency has an independent ledger asset. No exchange rates, cash-out or sum combining points and currency exists.
- First qualifying introduced buyer: 50 originator points. Event activation: 25 points once per existing/other-originator buyer and event. Reactivation adds 25 after 180 days without a qualifying paid ticket purchase. Repeat-event bonus: 250 points once per qualifying repeat event. One-off grants retain their first triggering sale, reverse on its full refund/cancellation and cannot be moved to a replacement sale.
- All rewards have the 60-second dev hold and are reconciled by the existing every-minute scheduler. Newly activated features do not backfill pre-v2 activity. Existing v1 points remain intact.
- Points can be exchanged for restricted credit: 500 points → 50 service-credit units in one event currency. Debit, credit issue, delivery record and idempotency key commit atomically. This per-offer test price does not establish a universal cash value for points.
- Service requests reserve the displayed asset and currency. Cancellation releases it. Platform administrators record dev fulfilment with evidence; the record is durable and unique. No supplier is booked, campaign dispatched, message sent, or money transferred by this programme.
- Refunds reverse each original beneficiary/asset allocation and can create a visible shortfall after spending. A shortfall in any asset blocks spending all assets. Ticket proceeds and attendee wallets are never debited.
- Programme pause stops new earning, exchanges and reservations. Existing refunds, cancellation and reconciliation remain repairable. Source failures persist with affected beneficiaries and retry/backoff; no successful-looking fallback balance is returned.

## Source integration and test boundary

Actual paid/refunded ticket records remain durable sources. The existing buyer Share & Earn programme is independent: its promoters are buyers, while this programme rewards organisers. Neither programme consumes or rewrites the other's rewards.

Accommodation, restaurant, experience and supplier settlement systems are not present in Carrot. The dev staff page explicitly records evidenced synthetic settlements for them and for transport acceptance scenarios. A directory or enquiry is not treated as a paid booking. Existing transport records do not consistently carry canonical Buyer identity, so they are not silently matched by an unverified contact. Live provider settlement adapters are a separate integration prerequisite, not simulated by a successful dependency fallback.

Owner dashboards expose reward balances, aggregated source/role totals, invitation links, levels, catalogue, requests and filtered/exportable multi-asset journals. They do not expose individual accommodation/transport receipts, buyer identities or contact details. Private spend cohorts use a minimum of five buyers; individual spend is never returned.

## Dev release and migration

`migrateGrowthWalletV2.ts` accepts only development mode and the exact `carrot-tickets-dev` database. It adds the points asset to existing point records, renames the journal/redemption amount field, records existing award ticket counts and flat-rate snapshots, and replaces the old single-asset unique index. It hashes financial IDs/amounts/postings/status before and after and refuses any financial mismatch. This is an explicit one-time metadata migration; no dual-format compatibility reader exists.

1. Build/test the new source. Pause only `carrot-growth-wallet-dev-reconcile`.
2. Deploy dev with `_GROWTH_REWARDS_ENABLED=false`. Ticket endpoints continue; the wallet is unavailable during maintenance.
3. Run the guarded dev migration with only the dev database credential. Preserve the migration receipt.
4. Additively set the dev service's `GROWTH_REWARDS_ENABLED=true`, verify startup and ledger reconciliation, then resume the dev scheduler.
5. Deploy dashboard and buyer-site dev branches. The buyer-site baseline was explicitly aligned with production before applying its invitation change. Keep `main`/`master` and production traffic untouched.
6. Run the guarded synthetic v2 seed; it refuses incomplete reruns and never resets existing credentials. Test owner, originator, referrer, admin, buyer, multiple categories, partial refund, levels and automatic clearing.

Detailed release receipts are stored outside the repositories in the workspace's `output/organizer-growth-wallet/phase2/` directory. Private account credentials stay in `/private/tmp` with mode 0600.
