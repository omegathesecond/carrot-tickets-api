import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { randomBytes, randomUUID } from 'crypto';
import { publicTicketRefundRoutes, adminTicketRefundRoutes, adminTagWithdrawalRoutes } from '../tagWithdrawal.route';
import tickets from '../tickets.route';
import { connectLedgerTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { seedVendorSessionToken, signBuyerSessionToken } from '../../__tests__/helpers/auth';
import { Buyer } from '@models/buyer.model';
import { Event } from '@models/event.model';
import { Ticket } from '@models/ticket.model';
import { TicketSale } from '@models/ticketSale.model';
import { TicketRefundRequest, TagWithdrawalRequest } from '@models/tagWithdrawalRequest.model';
import { TagWithdrawalPayoutService } from '@services/tagWithdrawalPayout.service';
import { YeboPayClient, YeboPayDisbursement } from '@services/payments/yebopay.client';
import { TicketService } from '@services/ticket.service';
import { ScanService } from '@services/scan.service';
import { EventService } from '@services/event.service';
import { EventPayoutService } from '@services/eventPayout.service';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';

const app = express();
app.use(express.json());
app.use('/public', publicTicketRefundRoutes);
app.use('/admin', adminTicketRefundRoutes);
app.use('/tags', adminTagWithdrawalRoutes);
app.use('/tickets', tickets);
const vendorId = String(new mongoose.Types.ObjectId());
const phone = '+26878422613';
let owner: string, buyer: string, other: string, eventId: string, ticketId: string;
const auth = (token: string) => ({ Authorization: 'Bearer ' + token });
const cancel = (token = owner, reason = 'Venue closed') => request(app)
  .put('/tickets/events/' + eventId + '/cancel').set(auth(token)).send({ reason });
const input = () => ({ eventId, ticketIds: [ticketId], expectedAmount: 8050, expectedPayoutAmount: 8050,
  country: 'SZ', method: 'mobile_money', fullName: 'Test Buyer', contactPhone: phone,
  provider: 'MTN MoMo', mobileNumber: phone, clientTxnId: randomUUID(), trackingToken: randomBytes(32).toString('hex') });
const manualInput = () => ({ ...input(), provider: 'Eswatini Mobile', mobileNumber: '+26866123456' });
const submit = (body: object, token = buyer) => request(app).post('/public').set(auth(token)).send(body);
const decide = (id: string, status: string, fields = {}) => request(app)
  .post('/admin/' + id + '/status').set(auth(owner)).send({ status, ...fields });
beforeAll(connectLedgerTestDb, 60000);
afterEach(async () => { jest.restoreAllMocks(); await clearTestDb(); });
afterAll(disconnectTestDb);
beforeEach(async () => {
  jest.spyOn(YeboPayClient.prototype, 'assertWithdrawalsReady').mockResolvedValue(undefined);
  jest.spyOn(YeboPayClient.prototype, 'findDisbursement').mockResolvedValue(null);
  jest.spyOn(YeboPayClient.prototype, 'getDisbursement').mockRejectedValue(new Error('Unexpected transfer lookup'));
  jest.spyOn(YeboPayClient.prototype, 'sendWithdrawal').mockImplementation(async p => ({
    id: 'refund-provider-id', status: 'SUCCEEDED', currency: 'SZL', channel: 'SZ.MTN_MOMO',
    payee_msisdn: p.msisdn, livemode: true, amount: p.amount.toFixed(2), operator_reference: 'MTN-PAID',
    external_ref: null, failure_code: null, failure_reason: null,
    metadata: { source: 'carrot_tickets', purpose: p.purpose, withdrawal_id: p.withdrawalId, event_id: p.eventId },
  }));
  owner = await seedVendorSessionToken(vendorId);
  other = await seedVendorSessionToken(String(new mongoose.Types.ObjectId()));
  const customer = await Buyer.create({ phone, name: 'Attendee', password: 'LocalFixtureOnly123!' });
  buyer = await signBuyerSessionToken(phone);
  const future = new Date(Date.now() + 864e5);
  const event = await Event.create({ vendorId, name: 'Summer concert', venue: 'Hall', eventDate: future,
    startTime: future, endTime: future, status: 'published', totalRevenue: 80.50,
    ticketTypes: [{ name: 'General', price: 100, quantity: 10, available: 9, sold: 1 }] });
  eventId = String(event._id);
  const ticket = await Ticket.create({ eventId, vendorId, ticketType: 'General', status: 'sold', price: 80.50,
    buyerId: customer._id, customerPhone: phone });
  ticketId = ticket.ticketId;
  const sale = await TicketSale.create({ vendorId, eventId, ticketIds: [ticket._id], buyerId: customer._id,
    soldBy: vendorId, soldByType: 'Vendor', quantity: 1, paymentMethod: 'mtn_momo', paymentStatus: 'completed',
    totalAmount: 80.50, platformFeeAmount: 0, resellerCommissionAmount: 0, organizerProceeds: 80.50, fundsCustody: 'carrot' });
  await Ticket.updateOne({ ticketId }, { saleId: sale._id });
});

it('blocks quotes and refund requests in every non-cancelled state, even after the event ends', async () => {
  const account = await Buyer.findOne({ phone });
  for (const status of ['draft', 'pending_approval', 'published', 'ongoing', 'completed']) {
    await Event.updateOne({ _id: eventId }, { status, endTime: new Date(Date.now() - 60_000) });
    await request(app).post('/public/lookup').set(auth(buyer)).send({ eventId }).expect(409);
    await submit(input()).expect(409);
    await submit(manualInput()).expect(409);
    const [ticket] = await TicketService.findTicketsForBuyer({ _id: account!._id, phone });
    expect(ticket).not.toMatchObject({ canRequestRefund: true });
  }
  expect(await TicketRefundRequest.countDocuments()).toBe(0);
  expect(YeboPayClient.prototype.sendWithdrawal).not.toHaveBeenCalled();
});

it('blocks manual claims and confirmation if the event is no longer cancelled', async () => {
  await cancel().expect(200);
  const { body: { data } } = await submit(manualInput()).expect(200);
  await Event.updateOne({ _id: eventId }, { status: 'completed' });
  await decide(data.id, 'processing').expect(409);
  await Event.updateOne({ _id: eventId }, { status: 'cancelled' });
  await decide(data.id, 'processing').expect(200);
  await Event.updateOne({ _id: eventId }, { status: 'ongoing' });
  await decide(data.id, 'paid', { paymentReference: 'not-paid', paymentCompleted: true }).expect(409);
  expect(await Ticket.findOne({ ticketId })).toMatchObject({ status: 'sold' });
});

it('allows the event owner to cancel once, stops admission, sales and organizer payouts', async () => {
  await submit(input()).expect(409);
  await request(app).post('/tickets/sales/' + ticketId + '/refund').set(auth(owner)).send({}).expect(404);
  expect(YeboPayClient.prototype.sendWithdrawal).not.toHaveBeenCalled();
  await cancel(other).expect(404);
  await cancel(await seedVendorSessionToken(vendorId, { permissions: [TicketsPermission.PUBLISH_EVENT] })).expect(403);
  await cancel(owner, '  ').expect(400);
  await cancel().expect(200);
  await cancel().expect(409);
  expect(await Event.findById(eventId)).toMatchObject({ status: 'cancelled', cancellationReason: 'Venue closed' });
  const scan = { ticketId, vendorId, scannedBy: vendorId, scannedByType: 'vendor' as const };
  expect(await ScanService.validateTicket(scan)).toMatchObject({ valid: false, message: expect.stringMatching(/cancelled/) });
  expect(await ScanService.checkInTicket(scan)).toMatchObject({ valid: false, message: expect.stringMatching(/cancelled/) });
  expect((await EventService.checkTicketAvailability(eventId, 'General', 1)).available).toBe(false);
  expect((await EventPayoutService.overview(eventId, vendorId)).reason).toMatch(/cancelled/);
  await expect(TicketService.refundTicket(ticketId, vendorId)).rejects.toThrow(/queue/);
});

it('protects ownership, rejects invalid amounts, unpaid and used tickets', async () => {
  await cancel().expect(200);
  await request(app).post('/public').send(input()).expect(401);
  await Buyer.create({ phone: '+26876111111', name: 'Recipient', password: 'LocalFixtureOnly123!' });
  const stranger = await signBuyerSessionToken('+26876111111');
  await Ticket.updateOne({ ticketId }, { customerPhone: '+26876111111' });
  await submit(input(), stranger).expect(409);
  await submit({ ...input(), expectedAmount: 10000 }).expect(409);
  await TicketSale.updateOne({}, { paymentStatus: 'pending' });
  await submit(input()).expect(409);
  await TicketSale.updateOne({}, { paymentStatus: 'completed' });
  await Ticket.updateOne({ ticketId }, { status: 'checked_in' });
  await submit(input()).expect(409);
  expect(await TicketRefundRequest.countDocuments()).toBe(0);
});

it('reserves once, tracks privately, and records the actual price exactly once after confirmation', async () => {
  await cancel().expect(200);
  const quote = await request(app).post('/public/lookup').set(auth(buyer)).send({ eventId }).expect(200);
  expect(quote.body.data).toMatchObject({ eligible: true, balance: 8050, feeAmount: 0 });
  const body = manualInput();
  const [a, b] = await Promise.all([submit(body).expect(200), submit(body).expect(200)]);
  const id = a.body.data.id;
  expect(b.body.data).toMatchObject({ id, status: 'pending', payoutAmount: 8050 });
  await submit(input()).expect(409);
  const account = await Buyer.findOne({ phone });
  const myTickets = () => TicketService.findTicketsForBuyer({ _id: account!._id, phone });
  expect((await myTickets())[0]).toMatchObject({ canRequestRefund: false, refund: { status: 'pending' } });
  expect(await TagWithdrawalRequest.countDocuments()).toBe(0);
  expect(JSON.stringify(await TicketRefundRequest.collection.findOne({}))).not.toContain(phone);
  expect(id).toMatch(/^[a-f0-9]{24}$/);
  const forbidden = await request(app).get('/admin/' + id).set(auth(other));
  expect(forbidden.body).toMatchObject({ success: false, message: 'Withdrawal request not found' });
  expect(forbidden.status).toBe(404);
  const detail = await request(app).get('/admin/' + id).set(auth(owner)).expect(200);
  expect(detail.body.data.details.mobileNumber).toBe(body.mobileNumber);
  const track = (token: string) => request(app).post('/public/' + id + '/track').set(auth(buyer)).send({ eventId, token });
  await track('invalid').expect(404);
  const payment = { paymentReference: 'PAID-01', paymentCompleted: true };
  await decide(id, 'paid', payment).expect(409);
  await decide(id, 'processing').expect(200);
  expect((await Ticket.findOne({ ticketId }))!.status).toBe('sold');
  await decide(id, 'paid', payment).expect(200);
  await decide(id, 'paid', payment).expect(200);
  expect((await track(body.trackingToken).expect(200)).body.data.status).toBe('paid');
  expect((await myTickets())[0]).toMatchObject({ canRequestRefund: false, refund: { status: 'paid', paymentReference: 'PAID-01' } });
  expect(await Ticket.findOne({ ticketId })).toMatchObject({ status: 'refunded' });
  expect(await TicketSale.findOne()).toMatchObject({ refundedAmount: 80.5, refundedQuantity: 1 });
  expect(await Event.findById(eventId)).toMatchObject({ totalRevenue: 0, totalTicketsSold: 0, status: 'cancelled' });
  await submit(input()).expect(409);
});

it('allows a corrected bank request after rejection without reducing revenue', async () => {
  await cancel().expect(200);
  const { body } = await submit(manualInput()).expect(200);
  await decide(body.data.id, 'rejected', { rejectionReason: 'Incorrect number' }).expect(200);
  const { provider, mobileNumber, ...data } = input();
  await submit({ ...data, country: 'ZA', method: 'bank_transfer', bank: { country: 'South Africa',
    bank: 'Test Bank', accountHolder: 'Test Buyer', accountType: 'Savings', branchCode: '123456', accountNumber: '012345678901' } }).expect(200);
  expect(await Event.findById(eventId)).toMatchObject({ totalRevenue: 80.50 });
});

it('groups multiple tickets into one payment and prevents any overlapping claim', async () => {
  const second = await addSecondTicket();
  await cancel().expect(200);
  const all = await request(app).post('/public/lookup').set(auth(buyer)).send({ eventId }).expect(200);
  expect(all.body.data.tickets).toHaveLength(2);
  expect(all.body.data.payoutAmount).toBe(13050);
  await submit({ ...input(), ticketIds: [ticketId, ticketId] }).expect(400);
  await submit({ ...input(), ticketIds: [ticketId, 'UNKNOWN'] }).expect(409);
  await submit(input()).expect(409);
  expect(await TicketRefundRequest.countDocuments()).toBe(0);
  const body = { ...manualInput(), ticketIds: [ticketId, second.ticketId], expectedAmount: 13050, expectedPayoutAmount: 13050 };
  const { body: { data } } = await submit(body).expect(200);
  await submit(input()).expect(409);
  expect(await TicketRefundRequest.countDocuments()).toBe(1);
  const list = await request(app).get('/admin').query({ eventId, search: second.ticketId }).set(auth(owner)).expect(200);
  expect(list.body.data.total).toBe(1);
  expect(list.body.data.items[0]).not.toHaveProperty('detailsEncrypted');
  await decide(data.id, 'processing').expect(200);
  const payment = { paymentReference: 'BATCH-01', paymentCompleted: true };
  // The second ticket changing must roll back even the first ticket's counters.
  const changed = data.tickets[1];
  await Ticket.updateOne({ ticketId: changed.ticketId }, { price: 1 });
  await decide(data.id, 'paid', payment).expect(409);
  expect(await Ticket.countDocuments({ status: 'refunded' })).toBe(0);
  expect(await Event.findById(eventId)).toMatchObject({ totalRevenue: 130.5, totalTicketsSold: 2 });
  expect(await TicketRefundRequest.findById(data.id)).toMatchObject({ status: 'processing', refundActive: true });
  await Ticket.updateOne({ ticketId: changed.ticketId }, { price: changed.amount / 100 });
  await decide(data.id, 'paid', payment).expect(200);
  await decide(data.id, 'paid', payment).expect(200);
  expect(await Ticket.countDocuments({ status: 'refunded' })).toBe(2);
  expect(await TicketSale.findOne()).toMatchObject({ refundedAmount: 130.5, refundedQuantity: 2 });
  expect(await Event.findById(eventId)).toMatchObject({ totalRevenue: 0, totalTicketsSold: 0 });
});

async function addSecondTicket() {
  const first = await Ticket.findOne({ ticketId });
  const second = await Ticket.create({ vendorId, eventId, buyerId: first!.buyerId, saleId: first!.saleId,
    price: 50, ticketType: 'General', status: 'sold' });
  await TicketSale.updateOne({}, { $push: { ticketIds: second._id }, $inc: { quantity: 1, totalAmount: 50 } });
  await Event.updateOne({}, { $inc: { totalRevenue: 50, totalTicketsSold: 1, 'ticketTypes.0.sold': 1 } });
  return second;
}

it('automatically pays a combined MTN refund once, even before the original event date', async () => {
  const second = await addSecondTicket();
  await cancel().expect(200);
  const body = { ...input(), ticketIds: [ticketId, second.ticketId], expectedAmount: 13050, expectedPayoutAmount: 13050 };
  const { body: { data } } = await submit(body).expect(200);
  expect(data).toMatchObject({ status: 'paid', automation: 'yebopay_mtn', paymentReference: 'MTN-PAID', payoutAmount: 13050 });
  expect(YeboPayClient.prototype.sendWithdrawal).toHaveBeenCalledWith({
    purpose: 'cancelled_event_refund', withdrawalId: data.id, eventId, amount: 130.5,
    msisdn: phone, reference: 'carrot-ticket-refund:' + data.id,
  });
  await submit(body).expect(200);
  await submit(input()).expect(409);
  expect(YeboPayClient.prototype.sendWithdrawal).toHaveBeenCalledTimes(1);
  expect(await Ticket.countDocuments({ status: 'refunded' })).toBe(2);
  expect(await TicketSale.findOne()).toMatchObject({ refundedQuantity: 2, refundedAmount: 130.5 });
  expect(await TagWithdrawalRequest.countDocuments()).toBe(0);
});

it('recovers a lost send response by reference on the sweep without a second payment', async () => {
  await cancel().expect(200);
  const send = jest.mocked(YeboPayClient.prototype.sendWithdrawal);
  const success = send.getMockImplementation()!;
  let remote!: YeboPayDisbursement;
  send.mockImplementationOnce(async p => { remote = await success(p); throw new Error('Lost reply'); });
  const { body: { data } } = await submit(input()).expect(200);
  expect(data.status).toBe('processing');
  expect(data.statusMessage).toMatch(/longer/);
  await decide(data.id, 'rejected', { rejectionReason: 'retry' }).expect(409);
  await decide(data.id, 'paid', { paymentReference: 'manual', paymentCompleted: true }).expect(409);
  expect(await Ticket.findOne({ ticketId })).toMatchObject({ status: 'sold' });
  jest.mocked(YeboPayClient.prototype.findDisbursement).mockResolvedValue(remote);
  await TicketRefundRequest.updateOne({ _id: data.id }, { nextCheckAt: new Date(0) });
  await TagWithdrawalPayoutService.sweep();
  expect(await TicketRefundRequest.findById(data.id)).toMatchObject({ status: 'paid', refundActive: false });
  expect(send).toHaveBeenCalledTimes(1);
});

it('uses the signed notification to check pending MoMo and never trusts a tag response for a refund', async () => {
  await cancel().expect(200);
  const send = jest.mocked(YeboPayClient.prototype.sendWithdrawal);
  const success = send.getMockImplementation()!;
  let remote!: YeboPayDisbursement;
  send.mockImplementationOnce(async p => { remote = await success(p); return { ...remote, status: 'PENDING' }; });
  const { body: { data } } = await submit(input()).expect(200);
  expect(data.status).toBe('processing');
  const get = jest.mocked(YeboPayClient.prototype.getDisbursement);
  get.mockResolvedValueOnce({ ...remote, metadata: { ...remote.metadata, purpose: 'after_event_withdrawal' } });
  await TagWithdrawalPayoutService.reconcileNotification(remote);
  expect(await TicketRefundRequest.findById(data.id)).toMatchObject({ status: 'processing', refundActive: true });
  get.mockResolvedValue(remote);
  await TagWithdrawalPayoutService.reconcileNotification(remote);
  await TagWithdrawalPayoutService.reconcileNotification(remote);
  expect(await TicketRefundRequest.findById(data.id)).toMatchObject({ status: 'paid' });
  expect(await TicketSale.findOne()).toMatchObject({ refundedQuantity: 1, refundedAmount: 80.5 });
  expect(send).toHaveBeenCalledTimes(1);
});

it('only hands off a definite MTN decline and keeps the tickets reserved', async () => {
  await cancel().expect(200);
  const send = jest.mocked(YeboPayClient.prototype.sendWithdrawal);
  const success = send.getMockImplementation()!;
  send.mockImplementationOnce(async p => ({ ...await success(p), status: 'FAILED', failure_code: 'PAYEE_NOT_FOUND' }));
  const { body: { data } } = await submit(input()).expect(200);
  expect(await TicketRefundRequest.findById(data.id)).toMatchObject({ status: 'pending', refundActive: true, manualHandoffAt: expect.any(Date) });
  await submit(input()).expect(409);
  await decide(data.id, 'processing').expect(200);
  await decide(data.id, 'paid', { paymentReference: 'manual-payment', paymentCompleted: true }).expect(200);
  expect(await Ticket.findOne({ ticketId })).toMatchObject({ status: 'refunded' });
  expect(send).toHaveBeenCalledTimes(1);
});

it('checks cancellation again immediately before transfer', async () => {
  await cancel().expect(200);
  jest.mocked(YeboPayClient.prototype.assertWithdrawalsReady).mockImplementationOnce(async () => {
    await Event.updateOne({ _id: eventId }, { status: 'published' });
  });
  const { body: { data } } = await submit(input()).expect(200);
  expect(YeboPayClient.prototype.sendWithdrawal).not.toHaveBeenCalled();
  expect(await TicketRefundRequest.findById(data.id)).toMatchObject({ status: 'processing', refundActive: true });
  await decide(data.id, 'processing').expect(409);
  expect(await Ticket.findOne({ ticketId })).toMatchObject({ status: 'sold' });
});

it('pays a held mixed refund once on the next sweep without requiring seller remittance', async () => {
  const original = await Ticket.findOne({ ticketId }).orFail();
  const buyerId = original.buyerId;
  await Ticket.updateOne({ ticketId }, { price: 20 });
  await TicketSale.updateOne({ _id: original.saleId }, {
    fundsCustody: 'vendor', paymentMethod: 'cash', totalAmount: 20, organizerProceeds: 20,
  });
  const ticketIds = [ticketId];
  for (const [fundsCustody, paymentMethod, quantity, price] of [
    ['reseller', 'cash', 1, 250], ['carrot', 'mtn_momo', 6, 6],
  ] as const) {
    const saleId = new mongoose.Types.ObjectId();
    const tickets = await Ticket.create(Array.from({ length: quantity }, () => ({
      eventId, vendorId, buyerId, saleId, ticketType: 'General', status: 'sold', price,
    })));
    ticketIds.push(...tickets.map(t => t.ticketId));
    await TicketSale.create({ _id: saleId, eventId, vendorId, buyerId, ticketIds: tickets.map(t => t._id),
      soldBy: vendorId, soldByType: fundsCustody === 'reseller' ? 'ResellerOperator' : 'Vendor',
      paymentStatus: 'completed', quantity, paymentMethod, fundsCustody, totalAmount: quantity * price });
  }
  await Event.updateOne({ _id: eventId }, { totalRevenue: 306, totalTicketsSold: 8, 'ticketTypes.0.sold': 8 });
  await cancel().expect(200);
  jest.spyOn(TagWithdrawalPayoutService, 'process').mockResolvedValueOnce(undefined);
  const body = { ...input(), ticketIds, expectedAmount: 30600, expectedPayoutAmount: 30600 };
  const { body: { data } } = await submit(body).expect(200);
  await TicketRefundRequest.updateOne({ _id: data.id }, {
    attempts: 37, nextCheckAt: new Date(0), processingError: 'Carrot has not received these sale funds.',
  });
  await TagWithdrawalPayoutService.sweep();
  await TagWithdrawalPayoutService.sweep();
  await submit(body).expect(200);
  expect(YeboPayClient.prototype.sendWithdrawal).toHaveBeenCalledTimes(1);
  expect(YeboPayClient.prototype.sendWithdrawal).toHaveBeenCalledWith(expect.objectContaining({
    amount: 306, reference: 'carrot-ticket-refund:' + data.id, withdrawalId: data.id,
  }));
  const paid = await TicketRefundRequest.findById(data.id).orFail();
  expect(paid).toMatchObject({ status: 'paid', providerStatus: 'SUCCEEDED', refundActive: false });
  expect(paid.processingError).toBeUndefined();
  expect(await Ticket.countDocuments({ status: 'refunded' })).toBe(8);
  expect(await TicketSale.countDocuments({ resellerRemitted: true })).toBe(0);
  expect(await Event.findById(eventId)).toMatchObject({ totalRevenue: 0, totalTicketsSold: 0 });
});

it('pays a new refund for an organizer POS sale without waiting for remittance', async () => {
  await cancel().expect(200);
  await TicketSale.updateOne({}, { fundsCustody: 'vendor', paymentMethod: 'pos_payment' });
  const { body: { data } } = await submit(input()).expect(200);
  expect(data).toMatchObject({ status: 'paid', payoutAmount: 8050 });
  expect(YeboPayClient.prototype.sendWithdrawal).toHaveBeenCalledTimes(1);
});

it('keeps concurrent reservations and staff access isolated in the existing payout collection', async () => {
  expect(TicketRefundRequest.collection.name).toBe(TagWithdrawalRequest.collection.name);
  const tag = await TagWithdrawalRequest.create({
    walletId: new mongoose.Types.ObjectId(), bandUid: 'abcdef01', eventId, eventName: 'Test',
    amount: 900, payoutAmount: 900, currency: 'SZL', country: 'SZ', method: 'mobile_money',
    detailsEncrypted: 'opaque', destinationSummary: 'test', clientTxnId: randomUUID(), inputHash: 'a', trackingHash: 'b',
  });
  await cancel().expect(200);
  const { body: { data } } = await submit(manualInput()).expect(200);
  const row = await TicketRefundRequest.collection.findOne({ _id: new mongoose.Types.ObjectId(data.id) });
  expect(row).toMatchObject({ refundActive: true });
  for (const key of ['active', 'canonical', 'walletId']) expect(row).not.toHaveProperty(key);
  expect(await TicketRefundRequest.findById(tag._id)).toBeNull();
  expect(await TagWithdrawalRequest.findById(data.id)).toBeNull();
  await request(app).get('/tags/' + data.id).set(auth(owner)).expect(404);
  await request(app).get('/admin/' + tag._id).set(auth(owner)).expect(404);
  await request(app).post('/tags/' + data.id + '/status').set(auth(owner)).send({ status: 'processing' }).expect(404);
  await decide(String(tag._id), 'processing').expect(404);
  for (const [path, id] of [['/admin', data.id], ['/tags', String(tag._id)]]) {
    const list = await request(app).get(path!).set(auth(owner)).expect(200);
    expect(list.body.data.total).toBe(1);
    expect(list.body.data.items[0]._id).toBe(id);
  }
  const copy = { ...row, _id: new mongoose.Types.ObjectId(), clientTxnId: randomUUID() };
  await expect(TicketRefundRequest.collection.insertOne(copy)).rejects.toMatchObject({ code: 11000 });
  await TicketRefundRequest.collection.insertOne({ ...copy, tickets: [{ ticketId: 'ABCD2345', ticketType: 'General', amount: 8050 }] });
  expect(await TicketRefundRequest.countDocuments()).toBe(2);
  expect(await TagWithdrawalRequest.countDocuments()).toBe(1);
  expect(await TagWithdrawalRequest.aggregate([{ $count: 'total' }])).toEqual([{ total: 1 }]);
  expect(await TicketRefundRequest.aggregate([{ $count: 'total' }])).toEqual([{ total: 2 }]);
});
