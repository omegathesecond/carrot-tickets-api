# Eswatini artist work permits

The Carrot website serves the Entertainer Permits tab, /verification and /home-affairs. All three use the existing Carrot API, database and account sign-in. Only the API holds PERMIT_DOCUMENT_KEY, an independent base64-encoded 32-byte key per environment. Preserve the key while encrypted records exist. The database must support transactions and TTL indexes.

## Staff enrollment

Only provision a grant after confirming the appointment, contact details and role with the organization. Bind PermitStaffGrant to a verified Carrot account by buyerId (string), email and phone. Set role to verifier or officer, validUntil to the appointment end, and active to true. Only designated decision makers have decide enabled. Do not set trainingArtist for institutional appointments. Carrot sign-in plus both contact codes are required for live review. A grant lasts at most 15 minutes per session. Disable access by setting active to false. Review outstanding assignments before changing staff.

Intake opens only with active verification and decision staff. Confirm the checklist, notice, retention schedule, legal basis and ministry procedures before enabling intake. Staff manually review each version. This workflow records an authorized decision and a separately issued external reference. It has no government registry connection and does not generate an official permit.

## Organizer requests

An event organizer can request permit documents from a listed entertainer for a published or ongoing event they own. The entertainer can decline, prepare a private draft or attach a draft for the same event. Only the entertainer can approve sharing. Approval creates a locked Home Affairs queue entry. The last document verification releases the case for assignment. Only an assigned officer can view verified files during review. Organizers can see the response to their request and cannot open the application or files. Pending requests expire after 30 days or at the end of the event day, whichever comes first.

## Testing

Create four private fictional accounts with an immutable permitTrainingUntil date, reserved example.test addresses, socialSuspendedAt set and no real contact details. Use unique random passwords. For /permit-organizer set the training organizer’s immutable permitOrganizerTarget to the fictional entertainer’s buyer ID. This account can only request for that artist using sample events. Bind two short-lived grants to the fictional Entertainer by setting trainingArtist to its buyer ID. Grant expiry must be no later than account expiry. These use normal Carrot password authentication, but their tokens only authorize the permit API and the artist’s read-only workspace. Sessions expire after one hour or at the account deadline, whichever comes first. Staff must sign in again after 15 minutes. Training users cannot use live grants or access live records. Only server-generated images and TEST- references are accepted. Never share real documents or personal information during training.

Applications and encrypted documents expire after 30 days. Withdrawal, decline or recording issuance deletes file bytes immediately. Audit events expire after 90 days. Keep documents out of public media, notifications, telemetry and chat. Check the TTL and unique indexes before enabling real intake.
