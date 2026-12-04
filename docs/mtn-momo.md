# MTN MoMo Integration — Carrot Tickets API

## Overview

MTN Mobile Money (MoMo) is a payment method gated behind the `MTN_MOMO_ENABLED` env var and also toggleable via the admin dashboard payment-method settings. **Both** the env flag AND the dashboard toggle must be on for MoMo to be active.

`MtnMomoClient.isConfigured()` returns `false` when credentials are absent, so the rest of the API runs safely while MoMo is disabled.

---

## Env Vars

> **Status:** the go-live steps below were executed — MoMo collection is live on
> `carrot-tickets-api` (europe-west1) with the `carrot-tickets-mtn-momo-*` secrets.
> They are kept as the reprovisioning/rotation runbook. All env vars and secret
> bindings are managed **directly on the Cloud Run service** (`gcloud run services
> update`); there is no cloudbuild env config — the deploy trigger updates the
> image only.

### Non-secret vars (managed on the Cloud Run service)

| Var | Current value (sandbox) | Notes |
|-----|------------------------|-------|
| `MTN_MOMO_ENABLED` | `false` | Flip to `true` at go-live |
| `MTN_MOMO_BASE_URL` | `https://sandbox.momodeveloper.mtn.com` | Change for prod — see below |
| `MTN_MOMO_TARGET_ENV` | `sandbox` | Change for prod — see below |
| `MTN_MOMO_CURRENCY` | `EUR` | Sandbox requires EUR; prod uses `SZL` |
| `MTN_MOMO_CALLBACK_URL` | _not yet set_ | Set at go-live: `https://<api-domain>/api/momo/callback` |

### Secret vars (bound on the Cloud Run service)

| Var | Secret Manager name | Description |
|-----|--------------------|----|
| `MTN_MOMO_SUBSCRIPTION_KEY` | `carrot-tickets-mtn-momo-sub-key` | Obtained from MTN MoMo Developer Portal |
| `MTN_MOMO_API_USER` | `carrot-tickets-mtn-momo-api-user` (existing platform) | New platform: User ID (Identity) from the collection account's System credentials |
| `MTN_MOMO_API_KEY` | `carrot-tickets-mtn-momo-api-key` (existing platform) | New platform: Credential Token (Password) issued with the User ID |

---

## One-Time Sandbox Provisioning

Before going live you must provision an API user and API key against the MTN sandbox. The script `scripts/provision-momo-sandbox.ts` does this automatically. Run it with the subscription key you got from the MTN MoMo Developer Portal:

```bash
MTN_MOMO_SUBSCRIPTION_KEY=<your-subscription-key> \
MTN_MOMO_BASE_URL=https://sandbox.momodeveloper.mtn.com \
npx ts-node scripts/provision-momo-sandbox.ts
```

The script prints `MTN_MOMO_API_USER` (a UUID) and `MTN_MOMO_API_KEY`. Save these — they go into Secret Manager at go-live.

---

## Go-Live Steps (when credentials are ready)

### 1. Create secrets in Secret Manager (deployer SA)

```bash
gcloud config configurations activate deployer
gcloud config set project contracts-470406

# Subscription key from MTN MoMo Developer Portal
echo -n "<SUBSCRIPTION_KEY>" | gcloud secrets create carrot-tickets-mtn-momo-sub-key \
  --data-file=- --project=contracts-470406

# API user UUID from provisioning script
echo -n "<API_USER_UUID>" | gcloud secrets create carrot-tickets-mtn-momo-api-user \
  --data-file=- --project=contracts-470406

# API key from provisioning script
echo -n "<API_KEY>" | gcloud secrets create carrot-tickets-mtn-momo-api-key \
  --data-file=- --project=contracts-470406
```

### 2. Grant secretAccessor to the Cloud Run runtime SA

First, look up the ACTUAL runtime SA for the `carrot-tickets-api` Cloud Run service:

```bash
gcloud run services describe carrot-tickets-api \
  --region=europe-west1 \
  --project=contracts-470406 \
  --format='value(spec.template.spec.serviceAccountName)'
```

Then grant access for each secret:

```bash
RUNTIME_SA="<output-from-above>"

for SECRET in carrot-tickets-mtn-momo-sub-key carrot-tickets-mtn-momo-api-user carrot-tickets-mtn-momo-api-key; do
  gcloud secrets add-iam-policy-binding $SECRET \
    --project=contracts-470406 \
    --member="serviceAccount:${RUNTIME_SA}" \
    --role="roles/secretmanager.secretAccessor"
done
```

### 3. Bind the secrets on the Cloud Run service

Env and secret bindings live ON the service, not in any cloudbuild config. Use
`--update-secrets` (additive) — NEVER `--set-secrets`, which wipes every other
binding on the service:

```bash
gcloud run services update carrot-tickets-api \
  --region=europe-west1 --project=contracts-470406 \
  --update-secrets=MTN_MOMO_SUBSCRIPTION_KEY=carrot-tickets-mtn-momo-sub-key:latest,MTN_MOMO_API_USER=carrot-tickets-mtn-momo-api-user:latest,MTN_MOMO_API_KEY=carrot-tickets-mtn-momo-api-key:latest
```

### 4. Update non-secret env vars with `--update-env-vars` (additive)

Flip the flag and set the callback URL:

- `MTN_MOMO_ENABLED=true`
- `MTN_MOMO_CALLBACK_URL=https://<api-domain>/api/momo/callback`

### 5. Enable the admin dashboard toggle

The admin dashboard payment-method toggle also gates MoMo. Both `MTN_MOMO_ENABLED=true` AND the dashboard toggle must be on for MoMo to be live.

---

## Sandbox → Production Cutover

When cutting over to production MTN MoMo (real money):

| Var | Sandbox value | Production value |
|-----|--------------|-----------------|
| `MTN_MOMO_BASE_URL` | `https://sandbox.momodeveloper.mtn.com` | `https://momoapi.momo.africa` (new platform; verify before cutover) |
| `MTN_MOMO_TARGET_ENV` | `sandbox` | `mtnswaziland` (the existing live value, unchanged by migration) |
| `MTN_MOMO_CURRENCY` | `EUR` | `SZL` |
| `MTN_MOMO_SUBSCRIPTION_KEY` | Sandbox key from portal | Production key from MTN portal |

Production credentials are created in the country partner portal, not by the sandbox provisioning script. In `https://partner.mtn.co.sz/`, sign into the **collection account**, open **System and device credentials**, and create a **System credential**. Store the User ID and Credential Token securely. Do not decode or alter either value. Token calls use `Authorization: Basic base64(USER_ID:CREDENTIAL_TOKEN)` and must include `X-Target-Environment` and the unchanged subscription key.

The new collection secrets are `carrot-tickets-mtn-momo-openapi-collection-user` and `carrot-tickets-mtn-momo-openapi-collection-token`. Bind them to the existing `MTN_MOMO_API_USER` and `MTN_MOMO_API_KEY` variables only when the new host's authentication and read-only account checks succeed. Use additive `--update-secrets` and `--update-env-vars` together on a staged revision, then verify before promoting traffic. Keep other bindings intact.

Carrot's after-event withdrawals remain a separate YeboPay API integration. The disbursement account has its own system credentials, stored as `carrot-tickets-mtn-momo-openapi-disbursement-user` and `carrot-tickets-mtn-momo-openapi-disbursement-token`, and its own existing subscription key. Those credentials belong in Carrot's YeboPay merchant channel, not this collection client.

MTN's migration keeps transaction paths, request/response payloads, subscription keys and the target-environment value unchanged. The new host uses its FQDN, not a pinned IP. If callback source IP filtering is configured, obtain the new source addresses from MTN before cutover; the migration document does not supply them. Callbacks remain hints followed by authoritative status polling. Never silently retry a transfer on the old host if the new host fails; uncertain transfers stay reserved for reconciliation, and confirmed initiation failures follow the existing manual handoff.
