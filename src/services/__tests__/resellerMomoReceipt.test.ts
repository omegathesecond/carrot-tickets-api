import mongoose from 'mongoose';
import request from 'supertest';
import jwt from 'jsonwebtoken';
const mockMomo = { isConfigured: jest.fn(), requestToPay: jest.fn(), getStatus: jest.fn() };
jest.mock('@services/payments/mtnMomo.client', () => ({ MtnMomoClient: jest.fn().mockImplementation(() => mockMomo) }));
import app from '@/app';
import { connectLedgerTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { seedOperator, seedEventWithTiers } from '../../__tests__/helpers/fixtures';
import { ResellerSaleService } from '@services/resellerSale.service';
import { TicketService } from '@services/ticket.service';
import { PaymentConfigService } from '@services/paymentConfig.service';
import { EventCouponService } from '@services/eventCoupon.service';
import { TicketSale } from '@models/ticketSale.model';
import { Ticket } from '@models/ticket.model';
import { SmsService } from '@services/sms.service';
import { EmailService } from '@services/email.service';

beforeAll(connectLedgerTestDb, 60000);
afterAll(disconnectTestDb);
beforeEach(async () => {
  mockMomo.isConfigured.mockReturnValue(true);
  mockMomo.requestToPay.mockResolvedValue({ referenceId: 'receipt-momo' });
  mockMomo.getStatus.mockResolvedValue({ status: 'SUCCESSFUL', raw: { amount: '350', currency: 'SZL' } });
  jest.spyOn(SmsService, 'sendTicketConfirmation').mockResolvedValue(true);
  jest.spyOn(EmailService, 'sendTicketConfirmation').mockResolvedValue(true);
  await PaymentConfigService.update({ mtnMomoEnabled: true, platformFeePercent: 0 });
});
afterEach(async () => { jest.restoreAllMocks(); jest.clearAllMocks(); await clearTestDb(); });

async function fixture(coupon = false) {
  const operator = await seedOperator();
  const event = await seedEventWithTiers([{ name: 'General', price: 100, quantity: 10 }, { name: 'VIP', price: 250, quantity: 10 }]);
  const codes = coupon ? await EventCouponService.create(event.eventId, event.vendorId, { count: 1, label: 'Receipt test', discountType: 'fixed', discountValue: 50, ticketTypeIds: [] }) : [];
  const created = await ResellerSaleService.createSale({ ...operator, operatorId: String(operator.operator._id),
    eventId: event.eventId, items: event.ticketTypeIds.map(ticketTypeId => ({ ticketTypeId, quantity: 1 })),
    customerName: 'Receipt buyer', customerPhone: '+26878422613', paymentMethod: 'mtn_momo',
    ...(coupon ? { couponCode: codes[0]!.code, expectedAmountCharged: 300 } : {}) });
  if (created.status !== 'pending') throw new Error('Expected pending MoMo sale');
  return { ...operator, ...event, created };
}

it.each([false, true])('returns printable mixed-tier tickets after payment, coupon=%s, and remains idempotent', async coupon => {
  const f = await fixture(coupon);
  mockMomo.getStatus.mockResolvedValue({ status: 'SUCCESSFUL', raw: { amount: coupon ? '300' : '350', currency: 'SZL' } });
  const result = await ResellerSaleService.finalizeSale(f.created.referenceId, f.resellerId);
  expect(result.status).toBe('completed');
  if (result.status !== 'completed') throw new Error('Expected completed');
  expect(result.currency).toBe('SZL');
  expect(result.tickets).toHaveLength(2);
  expect(result.tickets.map(t => t.ticketType).sort()).toEqual(['General', 'VIP']);
  expect(result.tickets.every(t => !!t.ticketId)).toBe(true);
  const retry = await ResellerSaleService.finalizeSale(f.created.referenceId, f.resellerId);
  expect(retry).toEqual(result);
  expect(await Ticket.countDocuments({ saleId: f.created.saleId })).toBe(2);
  expect(SmsService.sendTicketConfirmation).toHaveBeenCalledTimes(1);
});

it('returns the receipt through the route when background reconciliation already issued the tickets', async () => {
  const f = await fixture();
  await TicketService.finalizeMomoSale(f.created.referenceId);
  const token = jwt.sign({ scope: 'reseller', resellerId: f.resellerId, operatorId: String(f.operator._id), hubId: f.hubId }, process.env['JWT_SECRET']!);
  const response = await request(app).post(`/api/reseller/sales/${f.created.referenceId}/finalize`).set('Authorization', `Bearer ${token}`);
  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({ status: 'completed', saleId: f.created.saleId, currency: 'SZL', tickets: expect.any(Array) });
  expect(response.body.data.tickets).toHaveLength(2);
  expect(await Ticket.countDocuments({ saleId: f.created.saleId })).toBe(2);
});

it('does not announce a printable receipt while a concurrent finalizer is still issuing tickets', async () => {
  const f = await fixture();
  await TicketSale.updateOne({ _id: f.created.saleId }, { paymentStatus: 'completed' });
  const result = await ResellerSaleService.finalizeSale(f.created.referenceId, f.resellerId);
  expect(result).toEqual({ status: 'pending', saleId: f.created.saleId });
  expect(mockMomo.getStatus).not.toHaveBeenCalled();
});

it('fails visibly when a paid sale references missing ticket records', async () => {
  const f = await fixture();
  await TicketService.finalizeMomoSale(f.created.referenceId);
  await Ticket.deleteOne({ saleId: f.created.saleId });
  await expect(ResellerSaleService.finalizeSale(f.created.referenceId, f.resellerId)).rejects.toThrow(/receipt|issued tickets/i);
});

it('keeps pending and failed payments out of the print flow', async () => {
  const f = await fixture();
  mockMomo.getStatus.mockResolvedValueOnce({ status: 'PENDING' });
  expect(await ResellerSaleService.finalizeSale(f.created.referenceId, f.resellerId)).toMatchObject({ status: 'pending' });
  mockMomo.getStatus.mockResolvedValueOnce({ status: 'FAILED', raw: { reason: 'DECLINED' } });
  expect(await ResellerSaleService.finalizeSale(f.created.referenceId, f.resellerId)).toMatchObject({ status: 'failed', reason: 'DECLINED' });
  expect(await Ticket.countDocuments()).toBe(0);
});

it('never exposes another reseller receipt or contacts MTN for it', async () => {
  const f = await fixture();
  await expect(ResellerSaleService.finalizeSale(f.created.referenceId, String(new mongoose.Types.ObjectId()))).rejects.toThrow(/not authorized/i);
  expect(mockMomo.getStatus).not.toHaveBeenCalled();
});
