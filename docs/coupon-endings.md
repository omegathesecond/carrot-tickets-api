# Printed coupon entry on reseller devices

Reseller checkout accepts the full printed coupon code or its last **4, 5, 6, or 7 characters**. Operators type the ending into the existing Coupon code field and tap Apply coupon. Case and surrounding spaces are normalized. The quote returns the original full code, which the existing POS uses for checkout and receipts.

Full-code lookup, discount amounts, eligible tiers, expiry/disabled checks, payment reservations, and single-use redemption retain their existing behavior. An ending must identify exactly one coupon within the selected event, counting used and disabled coupons too. Ambiguous endings fail with an instruction to enter six or seven characters or the full code; no coupon is selected automatically. If a four-, five-, or six-character ending is ambiguous, enter the last seven characters or the full code.

This is an API update. It requires no coupon reprinting, database changes, or APK update. Public online checkout retains its existing full-code validation.

## SNAT SACCO Ruby Fest verification

A read-only production check at 2026-12-19T09:28:37Z found 12,774 coupons for the event, including all 12,773 coupons in the original printed batch. The last six characters had six duplicate pairs (12 affected coupons). The last seven characters were unique for all 12,774 coupons. Future collisions are rejected at lookup rather than assumed impossible.
