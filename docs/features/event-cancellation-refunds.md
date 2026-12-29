# Cancelled events and ticket refunds

An event owner or super-admin can cancel a published or ongoing event from its dashboard. The reason is public. Cancellation stops sales, entry scans and event payout approvals. It preserves the event and sale history. External ticket sellers handle their own refunds.

Buyers sign in with the account used for purchase, open **My Tickets**, and choose **Refund tickets** once per cancelled event. The website shows the total for all unused paid tickets in that event, even when the ticket list is filtered. A buyer can expand the breakdown and confirm one mobile money or bank destination. My Tickets and the private tracking link show progress.

The quote uses recorded ticket prices including discounts. It excludes booking fees, free tickets, checked-in tickets, paid refunds and tickets already in active requests. The ticket currency is preserved. Mixed currencies require support. An account-linked purchase takes precedence over a delivery phone or email. Tickets with no matching buyer account or contact require support.

## Processing

Open **Ticket refunds** and review the event, ticket breakdown, recipient and total. The same financial viewer and owner permissions as tag withdrawals apply. Choose **Start processing** to claim the request. Send one transfer for the displayed total, verify completion, then enter the reference and confirm payment. This queue uses manual payment confirmation for both bank and mobile money. The automated tag wallet worker does not send ticket refunds.

Decline only if no payment was sent. The buyer sees the reason and can correct their details. If the transfer outcome is uncertain, leave it in processing and reconcile before taking any further action. If a payment succeeded but confirmation failed, retry confirmation with the same reference. Never resend the money to fix a recording error.

## API and storage

- PUT /api/tickets/events/:eventId/cancel requires a reason.
- POST /api/public/ticket-refunds/lookup takes the event ID. The client confirms the returned ticket IDs and total when submitting to POST /api/public/ticket-refunds. The server recomputes the full selection inside the reservation transaction.
- POST /api/public/ticket-refunds/:id/track requires the buyer session, event ID and tracking token. Payout and contact details use the existing encrypted storage and are excluded from public responses.
- /api/admin/ticket-refunds shares the tag review operations for list, event filter, detail and status changes.

A separate collection and unique active index on tickets.ticketId protect all included tickets against overlaps. Payment confirmation updates ticket states, sale refund counters, event totals and the request together in one transaction. No tag balances are debited. The API needs the existing transaction-capable database and encryption key. Release the API before the website and dashboard.
