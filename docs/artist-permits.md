# Eswatini artist work permits

The Carrot website serves the Entertainer Permits tab, /verification and /home-affairs. All three use the existing Carrot API, database and account sign-in. Only the API holds PERMIT_DOCUMENT_KEY, an independent base64-encoded 32-byte key per environment. Preserve the key while encrypted records exist. The database must support transactions and TTL indexes.

## Staff enrollment

Only provision a grant after confirming the appointment, contact details and role with the organization. Bind PermitStaffGrant to a verified Carrot account by buyerId (string), email and phone. Set role to verifier or officer, validUntil to the appointment end, and active to true. Only designated decision makers have decide enabled. Do not set trainingArtist for institutional appointments. Carrot sign-in plus both contact codes are required for live review. A grant lasts at most 15 minutes per session. Disable access by setting active to false. Review outstanding assignments before changing staff.

Intake opens only with active verification and decision staff. Confirm the checklist, notice, retention schedule, legal basis and ministry procedures before enabling intake. Staff manually review each version. This workflow records an authorized decision and a separately issued external reference. It has no government registry connection and does not generate an official permit.

## Testing

In development only, bind two short-lived grants to a fictional Entertainer by setting trainingArtist to its buyer ID. These require normal Carrot sign-in and can only access that artist’s training cases. Only server-generated images and TEST- references are accepted. Never share real documents or personal information during training.

Applications and encrypted documents expire after 30 days. Withdrawal, decline or recording issuance deletes file bytes immediately. Audit events expire after 90 days. Keep documents out of public media, notifications, telemetry and chat. Check the TTL and unique indexes before enabling real intake.
