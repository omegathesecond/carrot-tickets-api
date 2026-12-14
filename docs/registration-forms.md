# Event registration forms

Organizers with EDIT_EVENT open Events → event → Registration. Enable a form, choose whether to collect it before payment or after purchase, select ticket types (empty selection means all), add questions/information, preview, and save. The Usutu template includes Montigny HQ/ Bhunya as a collection point.

Each applicable ticket has its own response, even in a mixed-tier group booking. The purchaser remains the owner/payment contact. The optional attendee-name field maps a response onto the name printed on that ticket. International phone numbers must include + and country code.

Before-payment forms are validated by the shared cart decision point and by direct box-office sales before charging. All asynchronous payment rails persist registration snapshots on the pending sale; fulfilment copies the corresponding snapshot to each ticket. No provider request happens when required registrations are absent or invalid. POS clients that cannot collect a before-payment form receive a visible error for those events; no silent bypass is provided.

After-purchase forms appear on My Tickets. Incomplete registration does not change payment status. Only the ticket's authenticated buyer, or its verified contact for a box-office ticket without a buyer account link, can submit. Submitted responses are immutable; a lost response can be recovered with Reload registration. Renaming a registered attendee through ticket-recipient reassignment is rejected.

Saved settings apply to new purchases. Each ticket retains the exact form/version and terms used at checkout. Editing the event form does not rewrite paid-ticket forms, accepted terms, or already-pending payment snapshots. Concurrent settings edits return 409. This feature does not publish an event or alter its approval state.

The organizer roster is paginated. Dropdown totals count completed registrations on active tickets. CSV export includes all registered tickets, one row per ticket, sale/payment status, form version, submitter/time and answers. Changed question labels remain distinct columns. The existing CSV encoder protects spreadsheet cells from formula injection.

The event's **Download attendee list** also includes every saved registration answer in its own column, using the same saved-label mapping as Registration → Export CSV. Issued group bookings have one row per ticket. Orders without issued tickets are excluded, including pending and failed payment attempts and their registration-only columns. Earlier form versions remain available on both downloads; no registration backfill or resubmission is needed. The sales-history export remains one row per purchase for financial reporting and is not a runner roster.

## Shared sources

The API's `src/registration/form.ts` is the canonical contract, validation and Usutu template. The dashboard's `src/registration/RegistrationFields.tsx` and `RegistrationAttendees.tsx` are the canonical React renderers. Generated copies are checked into the two independent frontend repositories so production builds do not depend on sibling local checkouts. Update them with:

```
node scripts/sync-registration.mjs /absolute/dashboard-checkout /absolute/website-checkout
```

Do not edit generated copies independently. No new dependencies, environment variables, secret bindings or database service are required; existing event, sale and ticket records carry the optional validated snapshots.

## Verification

Tests cover required/conditional questions, international phone and option validation, per-ticket alignment, stale forms, ownership, consent snapshots, duplicate submissions, mixed-tier free checkout, mocked MoMo initiate/confirm/idempotency, roster/export, template designer and buyer UI failure recovery. Existing cart, coupon, MoMo and checkout component regressions are run for the release. Local Chrome inspection verifies the 390px preview, exact additional collection point and under-18 guardian fields. Real payment, SMS and email actions are not used for testing.
