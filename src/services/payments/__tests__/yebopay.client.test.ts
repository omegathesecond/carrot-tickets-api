import crypto from 'crypto';
import {
  YeboPayClient,
  classifyEventType,
  classifyCheckoutStatus,
} from '@services/payments/yebopay.client';

const LIVE_KEY = 'ypk_live_abcdef0123456789';
const TEST_KEY = 'ypk_test_abcdef0123456789';

/** Sign a body the way YeboPay does, so the happy path is a real signature. */
function sign(rawBody: string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

describe('classifyEventType', () => {
  it('only checkout.completed mints', () => {
    expect(classifyEventType('checkout.completed')).toBe('success');
  });

  it('treats terminal checkout failures as rejected', () => {
    expect(classifyEventType('checkout.expired')).toBe('rejected');
    expect(classifyEventType('checkout.cancelled')).toBe('rejected');
  });

  // The money-losing case: a declined card is NOT terminal on YeboPay — the
  // PaymentIntent returns to requires_payment_method and the buyer retries in
  // place. Mapping this to 'rejected' would cancel a sale still being paid for.
  it('ignores charge.failed rather than rejecting the sale', () => {
    expect(classifyEventType('charge.failed')).toBe('ignore');
  });

  it('fails closed on an unknown event type', () => {
    expect(classifyEventType('checkout.completed.v2')).toBe('ignore');
    expect(classifyEventType('')).toBe('ignore');
  });
});

describe('classifyCheckoutStatus', () => {
  it('maps the lifecycle', () => {
    expect(classifyCheckoutStatus('COMPLETED')).toBe('success');
    expect(classifyCheckoutStatus('EXPIRED')).toBe('rejected');
    expect(classifyCheckoutStatus('CANCELLED')).toBe('rejected');
    expect(classifyCheckoutStatus('OPEN')).toBe('pending');
  });

  it('never reports an unknown status as paid', () => {
    expect(classifyCheckoutStatus('SETTLED')).toBe('pending');
  });
});

describe('sandboxMode', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('is undefined on a live key (YeboPay ignores the field)', () => {
    process.env['YEBOPAY_API_KEY'] = LIVE_KEY;
    expect(new YeboPayClient().sandboxMode()).toBeUndefined();
  });

  it('defaults a test key to real Stripe test mode', () => {
    process.env['YEBOPAY_API_KEY'] = TEST_KEY;
    delete process.env['YEBOPAY_SANDBOX_MODE'];
    expect(new YeboPayClient().sandboxMode()).toBe('stripe_test');
  });

  it('honours an explicit simulated override', () => {
    process.env['YEBOPAY_API_KEY'] = TEST_KEY;
    process.env['YEBOPAY_SANDBOX_MODE'] = 'simulated';
    expect(new YeboPayClient().sandboxMode()).toBe('simulated');
  });

  // No silent fallback: a typo must not quietly downgrade real Stripe test
  // coverage to clicking buttons.
  it('throws on an unrecognised mode', () => {
    process.env['YEBOPAY_API_KEY'] = TEST_KEY;
    process.env['YEBOPAY_SANDBOX_MODE'] = 'stripetest';
    expect(() => new YeboPayClient().sandboxMode()).toThrow(/Invalid YEBOPAY_SANDBOX_MODE/);
  });
});

describe('verifyWebhook', () => {
  const SECRET = 'whsec_carrot_test_secret';
  const body = JSON.stringify({ id: 'evt_1', type: 'checkout.completed', data: { id: 'co_1' } });
  const saved = { ...process.env };

  beforeEach(() => {
    process.env['YEBOPAY_WEBHOOK_SECRET'] = SECRET;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('accepts a correctly signed body', () => {
    expect(new YeboPayClient().verifyWebhook({ rawBody: body, signatureHeader: sign(body, SECRET) })).toBe(true);
  });

  it('rejects a body that changed after signing', () => {
    const header = sign(body, SECRET);
    const tampered = body.replace('co_1', 'co_2');
    expect(new YeboPayClient().verifyWebhook({ rawBody: tampered, signatureHeader: header })).toBe(false);
  });

  it('rejects a signature made with the wrong secret', () => {
    expect(
      new YeboPayClient().verifyWebhook({ rawBody: body, signatureHeader: sign(body, 'whsec_attacker') })
    ).toBe(false);
  });

  it('rejects a replayed signature outside the tolerance', () => {
    const stale = Math.floor(Date.now() / 1000) - 3600;
    expect(new YeboPayClient().verifyWebhook({ rawBody: body, signatureHeader: sign(body, SECRET, stale) })).toBe(false);
  });

  // Future-dated too — a clock-skewed forgery is still a forgery.
  it('rejects a far-future timestamp', () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    expect(new YeboPayClient().verifyWebhook({ rawBody: body, signatureHeader: sign(body, SECRET, future) })).toBe(false);
  });

  it('rejects a malformed header', () => {
    const c = new YeboPayClient();
    expect(c.verifyWebhook({ rawBody: body, signatureHeader: '' })).toBe(false);
    expect(c.verifyWebhook({ rawBody: body, signatureHeader: 'garbage' })).toBe(false);
    expect(c.verifyWebhook({ rawBody: body, signatureHeader: `t=${Math.floor(Date.now() / 1000)}` })).toBe(false);
    expect(c.verifyWebhook({ rawBody: body, signatureHeader: 'v1=deadbeef' })).toBe(false);
  });

  it('rejects a non-hex v1 without throwing', () => {
    const t = Math.floor(Date.now() / 1000);
    expect(new YeboPayClient().verifyWebhook({ rawBody: body, signatureHeader: `t=${t},v1=zzzz` })).toBe(false);
  });

  // Fails closed: an unconfigured secret must never mean "accept everything".
  //
  // Signed with the EMPTY secret on purpose. crypto.createHmac('sha256', '')
  // does not throw — it derives a real key from the empty string — so an
  // attacker who knows the secret is unset can forge a body that verifies
  // against `secret = ''`. Signing with the *correct* secret here would pass
  // even with the guard deleted, proving nothing.
  it('rejects a forgery signed with the empty secret when none is configured', () => {
    delete process.env['YEBOPAY_WEBHOOK_SECRET'];
    const forged = sign(body, '');
    expect(new YeboPayClient().verifyWebhook({ rawBody: body, signatureHeader: forged })).toBe(false);
  });
});

describe('after-event disbursement API client', () => {
  const env = { ...process.env };
  const result = { id: 'disb-1', status: 'PENDING', amount: '120.95', currency: 'SZL', channel: 'SZ.MTN_MOMO',
    payee_msisdn: '+26878422613', livemode: true, metadata: {}, failure_code: null };
  let http: jest.SpyInstance;
  const response = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as Response;
  beforeEach(() => {
    process.env['YEBOPAY_API_KEY'] = LIVE_KEY;
    process.env['YEBOPAY_WITHDRAWALS_ENABLED'] = 'true';
    process.env['MTN_MOMO_CALLBACK_URL'] = 'https://api.carrottickets.com/api/momo/callback';
    process.env['YEBOPAY_MTN_CHANNEL_ID'] = 'carrot-channel';
    http = jest.spyOn(global, 'fetch');
  });
  afterEach(() => { process.env = { ...env }; jest.restoreAllMocks(); });
  it.each([
    ['after_event_withdrawal', 'carrot-tag-withdrawal:withdrawal-1'],
    ['cancelled_event_refund', 'carrot-ticket-refund:withdrawal-1'],
  ] as const)('sends the correct metadata, amount, channel and stable reference for %s', async (purpose, reference) => {
    http.mockResolvedValue(response(201, { success: true, data: result }));
    await new YeboPayClient().sendWithdrawal({ purpose, withdrawalId: 'withdrawal-1', eventId: 'event-1', amount: 120.95, msisdn: '+26878422613', reference });
    const [url, options] = http.mock.calls[0]!;
    expect(url).toBe('https://api.yebopay.app/v1/disbursements');
    expect(options.headers).toMatchObject({ 'Idempotency-Key': reference, 'x-api-key': LIVE_KEY });
    const body = JSON.parse(options.body);
    expect(body.metadata).toEqual({ source: 'carrot_tickets', purpose, withdrawal_id: 'withdrawal-1', event_id: 'event-1' });
    expect(body).toMatchObject({ amount: 120.95, currency: 'SZL', own_channel_only: true, operator_callback_url: 'https://api.carrottickets.com/api/momo/disbursements/callback' });
    expect(body).not.toHaveProperty('feeAmount');
    expect(body).not.toHaveProperty('walletBalance');
  });
  it('accepts only an authoritative missing-reference response as an unsent transfer', async () => {
    http.mockResolvedValueOnce(response(404, { success: false, error: 'Not found' }));
    await expect(new YeboPayClient().findDisbursement('test')).rejects.toThrow();
    http.mockResolvedValueOnce(response(404, { success: false, code: 'DISBURSEMENT_NOT_FOUND' }));
    expect(await new YeboPayClient().findDisbursement('test')).toBeNull();
  });
  it('refuses a live payout if a sandbox key is bound', async () => {
    process.env['YEBOPAY_API_KEY'] = TEST_KEY;
    await expect(new YeboPayClient().sendWithdrawal({ purpose: 'after_event_withdrawal', withdrawalId: 'w', eventId: 'e', amount: 1, msisdn: '+26878422613', reference: 'r' })).rejects.toThrow('not configured');
    expect(http).not.toHaveBeenCalled();
  });
  it('refuses missing fee credit before reserving a balance', async () => {
    http.mockResolvedValueOnce(response(200, { success: true, data: [{ channel: 'SZ.MTN_MOMO', mode: 'PRODUCTION', disbursements: true, currency: 'SZL' }] }));
    http.mockResolvedValueOnce(response(402, { success: false, code: 'INSUFFICIENT_CREDIT' }));
    await expect(new YeboPayClient().assertWithdrawalsReady('+26878422613')).rejects.toThrow('transaction credits');
    expect(http).toHaveBeenCalledTimes(2);
  });
});
