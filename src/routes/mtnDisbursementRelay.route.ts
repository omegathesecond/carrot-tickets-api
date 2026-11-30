import { Router } from 'express';
import { safeEqual } from '@middleware/serviceAuth.middleware';
import { ApiResponseUtil } from '@utils/apiResponse.util';

const router = Router();
const ALLOWED_HEADERS = new Set(['authorization', 'ocp-apim-subscription-key', 'x-reference-id', 'x-target-environment', 'x-callback-url', 'content-type']);
const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const statusPath = new RegExp(`^/disbursement/v1_0/transfer/${UUID}$`);

// Transport only: YeboPay retains its transfer reference, credentials, status
// and billing. No Carrot wallet or withdrawal operation is performed here.
router.post('/', async (req, res) => {
  try {
    const secret = process.env['MTN_DISBURSEMENT_RELAY_KEY'];
    if (!secret) { ApiResponseUtil.error(res, 'MTN transport is not configured', 503); return; }
    if (!safeEqual(req.get('x-mtn-relay-key') || '', secret)) { ApiResponseUtil.unauthorized(res, 'Unauthorized transport request'); return; }
    const { method, path, headers, body } = req.body || {};
    const allowed = method === 'POST' && ['/disbursement/token/', '/disbursement/v1_0/transfer'].includes(path)
      || method === 'GET' && (typeof path === 'string' && statusPath.test(path) || path === '/disbursement/v1_0/account/balance');
    if (!allowed || !headers || typeof headers !== 'object' || Array.isArray(headers)
      || body !== undefined && (typeof body !== 'string' || body.length > 16_384)
      || method === 'GET' && body !== undefined) { ApiResponseUtil.error(res, 'Invalid MTN transport request', 400); return; }
    const forward: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      const key = name.toLowerCase();
      if (!ALLOWED_HEADERS.has(key) || typeof value !== 'string' || /[\r\n]/.test(value)) {
        ApiResponseUtil.error(res, 'Invalid MTN transport header', 400); return;
      }
      forward[key] = value;
    }
    if (!forward['authorization'] || !forward['ocp-apim-subscription-key']) {
      ApiResponseUtil.error(res, 'MTN authorization headers are required', 400); return;
    }
    const upstream = await fetch(`https://proxy.momoapi.mtn.com${path}`, {
      method, headers: forward, ...(body === undefined ? {} : { body }),
      redirect: 'error', signal: AbortSignal.timeout(25_000),
    });
    const responseBody = await upstream.text();
    res.status(upstream.status).set('Cache-Control', 'no-store')
      .set('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream').send(responseBody);
  } catch (error) {
    // Never retry a transfer or switch routes: MTN may already have accepted it.
    console.error('[mtn-disbursement-relay] transport failed', { error: error instanceof Error ? error.message : String(error) });
    ApiResponseUtil.error(res, 'MTN transport could not complete the request', 502);
  }
});
export default router;
