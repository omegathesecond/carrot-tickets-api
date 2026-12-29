import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { randomBytes, randomUUID } from 'crypto';
import { publicTicketRefundRoutes, adminTicketRefundRoutes } from '../tagWithdrawal.route';
import tickets from '../tickets.route';
import { connectLedgerTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { seedVendorSessionToken, signBuyerSessionToken } from '../../__tests__/helpers/auth';
import { Buyer } from '@models/buyer.model';
import { Event } from '@models/event.model';
import { Ticket } from '@models/ticket.model';
import { TicketSale } from '@models/ticketSale.model';
import { TicketRefundRequest, TagWithdrawalRequest } from '@models/tagWithdrawalRequest.model';
import { TicketService } from '@services/ticket.service';
import { ScanService } from '@services/scan.service';
import { EventService } from '@services/event.service';
import { EventPayoutService } from '@services/eventPayout.service';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';

const app = express();
app.use(express.json());
app.use('/public', publicTicketRefundRoutes);
app.use('/admin', adminTicketRefundRoutes);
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
const submit = (body: object, token = buyer) => request(app).post('/public').set(auth(token)).send(body);
const decide = (id: string, status: string, fields = {}) => request(app)
  .post('/admin/' + id + '/status').set(auth(owner)).send({ status, ...fields });
beforeAll(connectLedgerTestDb, 60000);
afterEach(clearTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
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
    soldBy: vendorId, soldByType: 'Vendor', quantity: 1, paymentMethod: 'cash', paymentStatus: 'completed',
    totalAmount: 80.50, platformFeeAmount: 0, resellerCommissionAmount: 0, organizerProceeds: 80.50, fundsCustody: 'carrot' });
  await Ticket.updateOne({ ticketId }, { saleId: sale._id });
});

it('allows the event owner to cancel once, stops admission, sales and organizer payouts', async () => {
  await submit(input()).expect(409);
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
  const body = input();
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
  expect(detail.body.data.details.mobileNumber).toBe(phone);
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
  const { body } = await submit(input()).expect(200);
  await decide(body.data.id, 'rejected', { rejectionReason: 'Incorrect number' }).expect(200);
  const { provider, mobileNumber, ...data } = input();
  await submit({ ...data, country: 'ZA', method: 'bank_transfer', bank: { country: 'South Africa',
    bank: 'Test Bank', accountHolder: 'Test Buyer', accountType: 'Savings', branchCode: '123456', accountNumber: '012345678901' } }).expect(200);
  expect(await Event.findById(eventId)).toMatchObject({ totalRevenue: 80.50 });
});

it('groups multiple tickets into one payment and prevents any overlapping claim', async () => {
  const first = await Ticket.findOne({ ticketId });
  const second = await Ticket.create({ vendorId, eventId, buyerId: first!.buyerId, saleId: first!.saleId,
    price: 50, ticketType: 'General', status: 'sold' });
  await TicketSale.updateOne({}, { $push: { ticketIds: second._id }, $inc: { quantity: 1, totalAmount: 50 } });
  await Event.updateOne({}, { $inc: { totalRevenue: 50, totalTicketsSold: 1, 'ticketTypes.0.sold': 1 } });
  await cancel().expect(200);
  const all = await request(app).post('/public/lookup').set(auth(buyer)).send({ eventId }).expect(200);
  expect(all.body.data.tickets).toHaveLength(2);
  expect(all.body.data.payoutAmount).toBe(13050);
  await submit({ ...input(), ticketIds: [ticketId, ticketId] }).expect(400);
  await submit({ ...input(), ticketIds: [ticketId, 'UNKNOWN'] }).expect(409);
  await submit(input()).expect(409);
  expect(await TicketRefundRequest.countDocuments()).toBe(0);
  const body = { ...input(), ticketIds: [ticketId, second.ticketId], expectedAmount: 13050, expectedPayoutAmount: 13050 };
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
  expect(await TicketRefundRequest.findById(data.id)).toMatchObject({ status: 'processing', active: true });
  await Ticket.updateOne({ ticketId: changed.ticketId }, { price: changed.amount / 100 });
  await decide(data.id, 'paid', payment).expect(200);
  await decide(data.id, 'paid', payment).expect(200);
  expect(await Ticket.countDocuments({ status: 'refunded' })).toBe(2);
  expect(await TicketSale.findOne()).toMatchObject({ refundedAmount: 130.5, refundedQuantity: 2 });
  expect(await Event.findById(eventId)).toMatchObject({ totalRevenue: 0, totalTicketsSold: 0 });
});
