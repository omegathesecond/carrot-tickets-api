import express from 'express';
import request from 'supertest';
jest.mock('@middleware/resellerAuth.middleware', () => ({
  authenticateReseller: (req: any, _res: any, next: any) => { req.reseller = { operatorId: 'op', resellerId: 'reseller' }; next(); },
  requireResellerPermission: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock('@services/operatorEventScope.service', () => ({ operatorMayActOnEvent: jest.fn(), resolveOperatorEventScope: jest.fn() }));
import router from '@routes/reseller.route';
import { operatorMayActOnEvent } from '@services/operatorEventScope.service';
import { ResellerSaleService } from '@services/resellerSale.service';
import { resellerSaleSchema } from '@validators/reseller.validator';
const app = express(); app.use(express.json()); app.use('/reseller', router);
const body = { eventId: '64b000000000000000000001', items: [{ ticketTypeId: '64b000000000000000000002', quantity: 1 }], paymentMethod: 'cash', couponCode: 'ct-test' };
afterEach(() => jest.restoreAllMocks());
it.each(['ct-test', '9abcdef', 'abcdef', 'bcdef', 'cdef'])('quotes coupon %s without requiring the sale total and normalizes its code', async couponCode => {
  (operatorMayActOnEvent as jest.Mock).mockResolvedValue(true);
  const quote = jest.spyOn(ResellerSaleService, 'quote').mockResolvedValue({ amountCharged: 50 } as any);
  const res = await request(app).post('/reseller/sales/quote').send({ ...body, couponCode });
  expect(res.status).toBe(200);
  expect(quote).toHaveBeenCalledWith(expect.objectContaining({ couponCode: couponCode.toUpperCase() }));
});
it('refuses coupons for an unassigned event before lookup', async () => {
  (operatorMayActOnEvent as jest.Mock).mockResolvedValue(false);
  const quote = jest.spyOn(ResellerSaleService, 'quote');
  const res = await request(app).post('/reseller/sales/quote').send(body);
  expect(res.status).toBe(403); expect(quote).not.toHaveBeenCalled();
});
it('requires a confirmed total for coupon redemption and preserves non-coupon sale validation', () => {
  expect(resellerSaleSchema.validate(body).error).toBeDefined();
  expect(resellerSaleSchema.validate({ ...body, expectedAmountCharged: 50 }).error).toBeUndefined();
  const { couponCode, ...plain } = body;
  expect(resellerSaleSchema.validate(plain).error).toBeUndefined();
});
it('surfaces dependency failures as errors', async () => {
  (operatorMayActOnEvent as jest.Mock).mockResolvedValue(true);
  jest.spyOn(ResellerSaleService, 'quote').mockRejectedValue(new Error('Coupon database unavailable'));
  const res = await request(app).post('/reseller/sales/quote').send(body);
  expect(res.status).toBe(500); expect(res.body.message).toBe('Coupon database unavailable');
});
