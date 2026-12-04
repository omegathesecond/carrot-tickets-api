import express from 'express';
import request from 'supertest';
import momoRoutes from '../momo.route';
const app = express(); app.use(express.json()); app.use('/api/momo', momoRoutes);
app.use((error: Error, _req: any, res: any, _next: any) => res.status(502).json({ error: error.message }));
const env = { ...process.env };
afterEach(() => { jest.restoreAllMocks(); process.env = { ...env }; });
it('forwards only to the configured YeboPay channel and never trusts the body to settle a withdrawal', async () => {
  process.env['YEBOPAY_MTN_CHANNEL_ID'] = 'carrot-owned-channel';
  process.env['YEBOPAY_BASE_URL'] = 'https://api.yebopay.app';
  const fetcher = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as Response);
  const body = { externalId: 'transfer', status: 'SUCCESSFUL', channelId: 'attacker-channel' };
  const r = await request(app).put('/api/momo/disbursements/callback').send(body);
  expect(r.status).toBe(200);
  expect(fetcher).toHaveBeenCalledWith('https://api.yebopay.app/webhooks/operators/mtn-momo/carrot-owned-channel', expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }));
});
it('surfaces callback delivery failures', async () => {
  process.env['YEBOPAY_MTN_CHANNEL_ID'] = 'carrot-owned-channel'; process.env['YEBOPAY_BASE_URL'] = 'https://api.yebopay.app';
  jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 503 } as Response);
  expect((await request(app).post('/api/momo/disbursements/callback').send({})).status).toBe(502);
});
