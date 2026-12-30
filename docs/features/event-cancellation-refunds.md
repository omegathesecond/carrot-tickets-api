# Cancelled events and ticket refunds

An event owner or super-admin can cancel a published or ongoing event from its dashboard. The reason is public. Cancellation stops sales, entry scans and event payout approvals. It preserves the event and sale history. External ticket sellers handle their own refunds.

Only cancelled events qualify. An event ending or changing dates does not open refunds. Buyers sign in with the account used for purchase, open **My Tickets**, and choose **Refund tickets** once per cancelled event. The website shows the total for all unused paid tickets in that event, even when the ticket list is filtered. A buyer can expand the breakdown and confirm one mobile money or bank destination. My Tickets and the private tracking link show progress.

The quote uses recorded ticket prices including discounts. It excludes booking fees, free tickets, checked-in tickets, paid refunds and tickets already in active requests. The quote uses the ticket currency. MTN MoMo pays in SZL at the same nominal amount as tag withdrawals. Mixed currencies require support. An account-linked purchase takes precedence over a delivery phone or email. Tickets with no matching buyer account or contact require support.

## Processing

**MTN MoMo in Eswatini** uses the automatic YeboPay worker and Carrot account configured for tag withdrawals. The buyer confirms one total. The API commits the reservation before the worker sends one transfer with purpose `cancelled_event_refund` and permanent reference `carrot-ticket-refund:<requestId>`. No staff approval, tag wallet or event end date is required.

Before sending, the worker rechecks cancellation, ownership, every sale and the reserved total. Carrot pays the full combined ticket value, including cash and POS receipts held by organizers or resellers. Seller remittance is separate and the refund does not mark cash as remitted. An event already paid out to the organizer still requires reconciliation before automatic payment. The dashboard shows the processing error. The worker checks existing transfers before attempting a send. Signed notifications and scheduled checks verify the provider result. An uncertain outcome keeps the reservation locked. Never send a separate payment for an automatic request.

**Bank accounts and Eswatini Mobile** use the same manual process as tag withdrawals. A definite MTN refusal or a failure before the first send can also move a request to manual processing. Open **Ticket refunds** to review the reason, event, ticket breakdown, recipient and total. The same financial viewer and owner permissions as tag withdrawals apply. Choose **Start processing** to claim the request. Send one transfer for the displayed total, verify completion, then enter the reference and confirm payment.

Decline only if no payment was sent. The buyer sees the reason and can correct their details. If the transfer outcome is uncertain, leave it in processing and reconcile before taking any further action. If a payment succeeded but confirmation failed, retry confirmation with the same reference. Never resend the money to fix a recording error.

## API and storage

- PUT /api/tickets/events/:eventId/cancel requires a reason.
- POST /api/public/ticket-refunds/lookup takes the event ID. The client confirms the returned ticket IDs and total when submitting to POST /api/public/ticket-refunds. The server recomputes the full selection inside the reservation transaction.
- POST /api/public/ticket-refunds/:id/track requires the buyer session, event ID and tracking token. Payout and contact details use the existing encrypted storage and are excluded from public responses.
- /api/admin/ticket-refunds shares the tag review operations for list, event filter, detail and status changes.

Refunds share the existing tagwithdrawalrequests collection. Refunds carry a buyer ID and tickets, while tag withdrawals carry a wallet ID. Each model scopes queries to its own records. A unique index on tickets.ticketId applies only while refundActive is true. Refunds omit the wallet-only active and canonical fields so they never enter the wallet reservation indexes. Payment confirmation updates ticket states, sale refund counters, event totals and the request together in one transaction. No tag balances are debited. The API needs the existing transaction-capable database and encryption key. Release the API before the website and dashboard.
