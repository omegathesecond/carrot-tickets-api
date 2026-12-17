# Growth Wallet release and super-admin controls

The existing organiser Growth Wallet navigation remains in place. Super admins open Growth Wallet > Super admin controls > Open admin controls. Ordinary organisers cannot access these endpoints, even with forged request owner IDs or sales permissions.

## Activation

Production initializes **deactivated**. A super admin enters a reason and chooses Activate Growth Wallet. The same control deactivates it immediately. It stops new ticket/shared/bonus/milestone rewards, credit exchanges, reservations, manual settlements and staff fulfilment. Existing balances and history remain readable; cancellations, refund/cancellation reversals and clearing of already awarded rewards continue. Transactions made during deactivation remain excluded after reactivation. Control changes and financial writes share a transactional programme lock. Activation history records actor, reason and effective time. The infrastructure flag GROWTH_REWARDS_ENABLED controls the route rollout; use the admin switch for incidents so refund processing remains operational.

## Base rates

10 points per paid ticket. Production clearing hold: 72 hours; dev: 60 seconds. Shared credits: 20% of recorded ticket service fees or an evidenced service settlement's retained margin, maximum 100 currency units per source. Split: 20% originator, 60% event, 20% latest accepted referrer. Missing originator/referrer shares pass to an eligible current event. Originator: 180 days; referral: 28 days; event influence: 7 days before to 3 after. Acquisition: 50 points; activation/reactivation: 25; dormancy: 180 days; repeat event: 250.

Starter: 0 tickets / 1x; Silver: 1,000 / 1.25x / 1,000 marketing credit / 10% cashless discount; Gold: 5,000 / 1.5x / 3,500 / 25%; Platinum: 10,000 / 2x / 7,500 / 50%. Preferred 1.75x and Exclusive 2x require admin approval. Milestone credit is once per tier, in the qualifying event's currency. Refunds can reverse benefits and block spending on a deficit.

500 points exchanges to 50 restricted currency units; service requests apply 10 units before the tier cashless discount. Points-only request costs: homepage 1,000; notification 2,500; cashless 500; featured 750; supplier 1,000. SZL and ZAR and each credit bucket remain separate. There is no cash-out or automatic expiry.

All these rates, thresholds, holds, durations, split percentages, point bonuses, offer prices and manual service settlement availability are set by super admins. Publishing requires a reason and the version being edited. Concurrent stale edits return 409. Versions are immutable and selected by the transaction's creation/purchase timestamp. Earlier awards and refunds use their original version. Reserved requests retain their original price and policy.

## Deployment

Use existing MongoDB environment bindings; do not replace them or seed production. Run the explicit migrateGrowthRates metadata migration against dev with the wallet route temporarily disabled. It adds immutable historical policy definitions, activation history and policy references to old redemption requests; journal amounts and balances must remain identical. It refuses production.

A new production programme requires empty Growth collections, explicit database-name binding GROWTH_DATABASE_NAME, and GROWTH_REWARDS_ENABLED=true. Initialize indexes and base policy with NODE_ENV=production, which starts deactivated and creates no balances or journals. Existing ticket, buyer, payment and payout collections are not modified by initialization. API production deploys through the inline main trigger (also updates the realtime image); preserve all existing env/secret bindings. The buyer site production branch is master, dashboard main. Keep fictional previews dev-only.

Configure one scheduler with `python3 scripts/configure-growth-scheduler.py --environment=prod` (dev uses --environment=dev). It uses the environment's existing service key and internal reconcile endpoint, every minute. Never log keys. Verify actual serving revisions, healthy endpoints, untouched secret bindings, deactivated state and scheduler response before handover.

## Operational limits and rollback

Service settlements are explicit, evidenced super-admin records. No live accommodation, transport, restaurant or supplier adapter is asserted. Staff service requests require proof of fulfilment; no campaign, SMS, provider booking or payment is dispatched by these actions. Credits do not change ticket payouts or buyer balances.

For an incident, deactivate in the admin controls first. Keep the ledger online for refunds and inspection. To roll back the application, disable the route rollout flag additively and return traffic to the recorded prior API revision and prior canonical Pages deployments. Keep all Growth records; never delete or replay financial history to roll back. The rate version and activation audit make subsequent investigation reviewable.
