# After-event MTN MoMo withdrawals

Carrot is an ordinary YeboPay API client. Carrot computes and displays the tag
balance, its own withdrawal fee, and the recipient amount. YeboPay receives only
the net payout plus client references; it never reads the Carrot database or
calculates Carrot's customer fees.

Only new requests for `country=SZ`, `method=mobile_money`, `provider=MTN MoMo`
enter automatic processing. The event must have ended and withdrawals must be
enabled. Existing requests and other withdrawal methods keep their selected
workflow; this release does not pay historical requests automatically.

The shared wallet transaction reserves the balance and stores the fee snapshot
and durable processing row before any transfer. The worker uses a cross-instance
lease and one permanent `carrot-tag-withdrawal:<requestId>` key. It always recovers
an existing transfer before attempting a POST, and verifies amount, recipient,
currency, live mode and client references before settlement. The shared wallet
ledger writer closes the wallet once on confirmed success. Definite provider
failure releases it. Network errors, timeouts and unknown results keep it reserved
and expose a processing error on the private tracking page and staff screen.
Staff cannot manually mark an automatic request paid or release its reservation.

Configuration (append to current bindings; do not replace them):

- Existing `YEBOPAY_API_KEY`: live key belonging to Carrot's own merchant, with
  existing scopes plus `disbursements.read` and `disbursements.write`.
- `YEBOPAY_WITHDRAWALS_ENABLED=true` only once the live setup has passed preflight.
- `YEBOPAY_MTN_CHANNEL_ID`: Carrot's own MTN channel ID.
- Existing `MTN_MOMO_CALLBACK_URL`: the registered Carrot callback host; disbursement
  notifications arrive at `/api/momo/disbursements/callback` on that same origin
  and are forwarded to YeboPay's channel callback API. No collection credentials
  or collection callback registration is changed.

Signed YeboPay events wake the worker and cause an authoritative API status read.
A minute background sweep is registered. A Cloud Scheduler request to
`POST /internal/withdrawals/reconcile` is also required for Cloud Run instances
that throttle CPU while idle. It uses the existing service authentication key,
`x-user-id=system`, `x-user-type=vendor`; do not expose that key in logs.

Amounts in the tag ledger are integer cents. YeboPay amounts are major units:
12345 cents less a 250-cent Carrot fee means a 120.95 SZL disbursement.
The tag ledger's existing ZAR denomination is at parity with SZL; Carrot retains
that original ledger currency while requesting the Eswatini operator payout in SZL.

No real-money test is included in the automated suite. Providers are mocked and
wallet transactions run against an isolated local MongoDB replica set.

Carrot alone receives its first 1,000 successful YeboPay disbursements free.
YeboPay reserves a free slot for each submitted payout, consumes it on confirmed
success, and returns it on definite failure. An uncertain result retains its slot.
The allowance is managed under the merchant's Disbursement billing tab in
YeboPay Admin. Configure the paid tariff in Settings → Mobile-money disbursement
fees and arrange paid billing before the allowance ends. No paid tariff is
invented if one is missing; new payouts then fail preflight explicitly. Other
clients retain their own pricing. This is independent of Carrot's attendee
withdrawal fee and does not fund the recipient amount in Carrot's MTN account.
