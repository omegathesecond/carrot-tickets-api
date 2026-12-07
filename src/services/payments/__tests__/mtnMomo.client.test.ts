import { MtnMomoClient } from '@services/payments/mtnMomo.client';

describe('MtnMomoClient', () => {
  const env = process.env;
  const originalFetch = global.fetch;
  beforeEach(() => {
    process.env = { ...env, MTN_MOMO_ENABLED: 'true', MTN_MOMO_BASE_URL: 'https://sb', MTN_MOMO_SUBSCRIPTION_KEY: 'sub', MTN_MOMO_API_USER: 'u', MTN_MOMO_API_KEY: 'k', MTN_MOMO_TARGET_ENV: 'sandbox', MTN_MOMO_CURRENCY: 'EUR' };
  });
  afterEach(() => { process.env = env; global.fetch = originalFetch; jest.restoreAllMocks(); });

  it('authenticates on the new platform with the User ID, Credential Token and target environment', async () => {
    process.env['MTN_MOMO_BASE_URL'] = 'https://momoapi.momo.africa';
    process.env['MTN_MOMO_TARGET_ENV'] = 'mtnswaziland';
    process.env['MTN_MOMO_API_USER'] = 'LSMtIy0jMTc=';
    process.env['MTN_MOMO_API_KEY'] = 'credential-token';
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'T', expires_in: 3600 }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'SUCCESSFUL' }) });
    global.fetch = fetchMock;
    await new MtnMomoClient().getStatus('existing-reference');
    expect(fetchMock.mock.calls[0]).toEqual(['https://momoapi.momo.africa/collection/token/', expect.objectContaining({
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from('LSMtIy0jMTc=:credential-token').toString('base64')}`,
        'Ocp-Apim-Subscription-Key': 'sub',
        'X-Target-Environment': 'mtnswaziland',
      },
    })]);
    expect(fetchMock.mock.calls[1][0]).toBe('https://momoapi.momo.africa/collection/v1_0/requesttopay/existing-reference');
  });

  it('refuses to contact MTN without the target environment', async () => {
    delete process.env['MTN_MOMO_TARGET_ENV'];
    const fetchMock = jest.fn();
    global.fetch = fetchMock;
    const client = new MtnMomoClient();
    expect(client.isConfigured()).toBe(false);
    await expect(client.getStatus('ref')).rejects.toThrow('target environment');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not initiate a payment after a malformed token response', async () => {
    const fetchMock = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ expires_in: 3600 }) });
    global.fetch = fetchMock;
    await expect(new MtnMomoClient().requestToPay({ amount: 100, currency: 'SZL', payerMsisdn: '26878422613', externalId: 'SALE-INVALID', payerMessage: 'Tickets' })).rejects.toThrow('token response is invalid');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('requestToPay returns the generated referenceId on 202', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'T', expires_in: 3600 }) }) // token
      .mockResolvedValueOnce({ ok: true, status: 202, text: async () => '' });                          // requesttopay
    (global as any).fetch = fetchMock;
    const c = new MtnMomoClient();
    const r = await c.requestToPay({ amount: 100, currency: 'EUR', payerMsisdn: '26876123456', externalId: 'SALE-1', payerMessage: 'Tickets' });
    expect(r.referenceId).toMatch(/[0-9a-f-]{36}/);
  });

  it('requestToPay strips WAF-hostile characters (parentheses) from the note fields', async () => {
    let sentBody: any;
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'T', expires_in: 3600 }) }) // token
      .mockImplementationOnce(async (_url: string, init: any) => { sentBody = JSON.parse(init.body); return { ok: true, status: 202, text: async () => '' }; });
    (global as any).fetch = fetchMock;
    const c = new MtnMomoClient();
    await c.requestToPay({ amount: 100, currency: 'EUR', payerMsisdn: '26876123456', externalId: 'SALE-1', payerMessage: 'Carrot Tickets - General (Presale) x1' });
    // MTN's F5 WAF rejects the whole request if the body contains '(' or ')'.
    expect(sentBody.payerMessage).not.toMatch(/[()]/);
    expect(sentBody.payeeNote).not.toMatch(/[()]/);
    expect(sentBody.payerMessage).toBe('Carrot Tickets - General Presale x1');
  });

  it('requestToPay hides raw upstream detail and throws a generic message on a non-202', async () => {
    const wafHtml = '<html><head><title>Request Rejected</title></head><body>The requested URL was rejected. Your support ID is: 10745831898339000904</body></html>';
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'T', expires_in: 3600 }) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => wafHtml });
    (global as any).fetch = fetchMock;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const c = new MtnMomoClient();
    let msg = '';
    try { await c.requestToPay({ amount: 100, currency: 'EUR', payerMsisdn: '26876123456', externalId: 'S', payerMessage: 'Tickets' }); }
    catch (e: any) { msg = e.message; }
    expect(msg).not.toContain('Request Rejected');
    expect(msg).not.toContain('support ID');
    expect(msg).not.toMatch(/HTTP \d/);
    expect(msg).toMatch(/balance|try again/i);
  });

  it('getStatus throws a generic message on a non-ok response', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'T', expires_in: 3600 }) })
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'boom' });
    (global as any).fetch = fetchMock;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const c = new MtnMomoClient();
    await expect(c.getStatus('ref-1')).rejects.toThrow(/try again/i);
  });

  it('getStatus maps MTN status', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'T', expires_in: 3600 }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'SUCCESSFUL' }) });
    (global as any).fetch = fetchMock;
    const c = new MtnMomoClient();
    const s = await c.getStatus('ref-1');
    expect(s.status).toBe('SUCCESSFUL');
  });
});
