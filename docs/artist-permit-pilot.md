# Eswatini artist permit pilot

Use fictional data only. The staff screens simulate document review, a decision, and recording a reference. No government record is created. A verified label means that a Carrot reviewer checked that file version manually. It does not certify identity or authenticity.

## Local testing

The web development server requires VITE_PERMIT_PILOT=1 and VITE_API_BASE_URL pointed at the isolated local API. The API requires NODE_ENV set to test or development, PERMIT_PILOT=1, a separate random 32-byte PERMIT_DOCUMENT_KEY in base64 and a MongoDB replica set. Keep the key out of the browser and separate from the operator PIN key. Use the isolated pilot launcher for intercepted email and mobile codes. Do not use production services.

- Entertainers use /entertainer?tab=permits with their verified accounts. They can link an event or name the performance, enter travel dates, create a draft, upload sample images, correct individual files, withdraw and track decisions.
- Staff enter through /home-affairs. Provision identities separately in PermitStaff. The server resolves the role, active status, session expiry and decision permission on every request. No public staff enrollment exists.
- A verifier claims a submission and views each current version before marking it verified. An officer claims the verified case. A correction discards that file, suspends officer file access and returns the replacement through verification. Only an assigned officer with the decision grant can approve, decline or record a reference.
- GET /api/permits/mine and GET /api/permits/staff/cases are separate queues. Case actions carry the current revision. Case details and image reads require authorization and a committed audit entry. No shared file URL, print button or attachment in notifications. A viewer with device access can still copy or photograph a screen.

## Storage and deletion

Private images are decoded and re-encoded as JPEG, stripped of source metadata and encrypted with AES-GCM. Each image is bound to its case, applicant, document type and version. Legal names and correction or refusal notes are encrypted separately. Stage names, performance details, dates, status and staff identifiers remain queryable in the database. An unassigned reviewer receives limited queue information without legal names, files or travel dates.

The pilot deletes files on withdrawal, refusal and recorded issuance. Cases expire 30 days after creation. The service checks expiry immediately and MongoDB TTL removes expired records asynchronously. Activity records expire after 90 days. These are demonstration settings, not an official retention schedule. The local demo discards everything on shutdown.

## Decisions to agree with Home Affairs before real use

1. Confirm the correct immigration process for each engagement, any sponsor and arts council steps, document types, fees, decision authority and official record of issuance. The starter checklist comes from the design reference.
2. Agree on an authorized channel, integration contract, identity verification standards, official reviewer onboarding, delegation, revocation, case reassignment and separation of duties.
3. Establish processing responsibilities, lawful basis, notices, hosting, retention, backup deletion, incident reporting and applicant rights. Confirm handling of police records and minors before accepting either.
4. Validate key management and recovery, access monitoring, independent audit retention, secure staff authentication, device controls and document scanning. Test with the ministry in a sandbox and conduct a privacy and security review before accepting live data.

[Immigration Department](https://www.gov.sz/index.php/ministries-departments/ministry-of-home-affairs?id=307%3Aimmigration) · [Home Affairs service charter](https://www.gov.sz/images/MOHA/home-affairs-service-charter.pdf#page=31)
