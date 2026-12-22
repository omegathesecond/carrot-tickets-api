import { Buyer } from '@models/buyer.model';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { randomBytes, randomUUID } from 'crypto';
import { publicTagWithdrawalRoutes, adminTagWithdrawalRoutes } from '../tagWithdrawal.route';
import { connectLedgerTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { signAdminSessionToken, seedVendorSessionToken, signBuyerSessionToken } from '../../__tests__/helpers/auth';
import { Event } from '@models/event.model';
import { EventTag } from '@models/eventTag.model';
import { Wallet } from '@models/wallet.model';
import { WalletWithdrawal } from '@models/walletWithdrawal.model';
import { TagWithdrawalRequest } from '@models/tagWithdrawalRequest.model';
import { migrateTagWithdrawalDedup } from '../../scripts/migrate-tag-withdrawal-dedup';
import { LedgerEntry } from '@models/ledgerEntry.model';
import { WalletService } from '@services/wallet.service';
import { ReconciliationService } from '@services/reconciliation.service';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';
import { EventStatus } from '@interfaces/event.interface';
import { SecurityRateLimitService } from '@services/securityRateLimit.service';
import { PublicController } from '@controllers/public.controller';

const app = express();
app.use(express.json());
app.use('/public', publicTagWithdrawalRoutes);
app.use('/admin', adminTagWithdrawalRoutes);
app.get('/events/:eventId', PublicController.getPublicEvent);
app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ message: err.message }));
let admin: string;
let customer: string;
let event: any;
let wallet: any;
let input: any;
const bank = { country: 'South Africa', bank: 'Test Bank', accountHolder: 'Attendee Name', accountType: 'Savings', branchCode: '123456', accountNumber: '012345678901' };
const auth = (token = admin) => ({ Authorization: `Bearer ${token}` });
const post = (body = input) => request(app).post('/public').set(auth(customer)).send(body);
const decision = (id: string, body: any, token = admin) => request(app).post(`/admin/${id}/status`).set(auth(token)).send(body);

beforeAll(connectLedgerTestDb, 60000);
afterEach(clearTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  process.env['OPERATOR_PIN_ENCRYPTION_KEY'] = Buffer.alloc(32, 9).toString('base64');
  admin = await signAdminSessionToken();
  await Buyer.create({ phone: '+26878422613', name: 'Attendee', password: 'LocalFixtureOnly123!'  });
  customer = await signBuyerSessionToken('+26878422613');
  const past = new Date(Date.now() - 864e5);
  event = await Event.create({ vendorId: new mongoose.Types.ObjectId(), name: 'Withdrawal test event', venue: 'Test',
    eventDate: past, startTime: past, endTime: past, cashless: true, tagWithdrawalsEnabled: true, status: EventStatus.PUBLISHED, currency: 'SZL', ticketTypes: [] });
  await EventTag.create({ eventId: event._id, bandUid: '0ae98d36' });
  wallet = await Wallet.create({ eventId: event._id, bandUid: '0ae98d36', currency: 'ZAR' });
  await WalletService.topUpAtDesk({ walletId: String(wallet._id), eventId: String(event._id), amount: 12345,
    method: 'cash', recordedBy: 'test-fixture', clientTxnId: randomUUID() });
  input = { bandUid: '0A:E9:8D:36', eventId: String(event._id), expectedAmount: 12345, expectedPayoutAmount: 12345, country: 'ZA', method: 'bank_transfer',
    fullName: 'Attendee Name', contactPhone: '+26878422613', email: 'attendee@example.com', bank,
    clientTxnId: randomUUID(), trackingToken: randomBytes(32).toString('hex') };
});

it('allows signed-in normalized lookup scoped to the selected event and uses the ledger wallet currency', async () => {
  const res = await request(app).post('/public/lookup').set(auth(customer)).send({ bandUid: '0A:E9:8D:36', eventId: String(event._id) });
  expect(res.status).toBe(200);
  expect(res.body.data).toMatchObject({ eligible: true, balance: 12345, currency: 'ZAR' });
  expect(res.body.data).not.toHaveProperty('buyerId');
});

it('blocks wallet withdrawal lookup and direct submission even with event withdrawals enabled', async () => {
  await Wallet.updateOne({ _id: wallet._id }, { $set: { withdrawalBlockedAt: new Date() } });
  const lookup = await request(app).post('/public/lookup').set(auth(customer))
    .send({ bandUid: input.bandUid, eventId: input.eventId });
  expect(lookup.body.data).toMatchObject({ eligible: false, balance: 12345, reason: 'Withdrawals are disabled for this tag.' });
  expect((await post()).status).toBe(409);
  expect(await TagWithdrawalRequest.countDocuments()).toBe(0);
  expect(await Wallet.findById(wallet._id)).toMatchObject({ status: 'active', balance: 12345, cashFundedBalance: 12345 });
  await Wallet.updateOne({ _id: wallet._id }, { $unset: { withdrawalBlockedAt: 1 } });
  expect((await post()).status).toBe(200);
});

it('accepts a signed-in request without ownership checks, reserving funds without recording them paid', async () => {
  const res = await post();
  expect(res.status).toBe(200);
  expect(res.body.data).toMatchObject({ status: 'pending', amount: 12345, method: 'bank_transfer' });
  const after = await Wallet.findById(wallet._id);
  expect(after).toMatchObject({ status: 'frozen', balance: 12345, cashFundedBalance: 12345 });
  expect(await WalletWithdrawal.countDocuments()).toBe(0);
  expect((await ReconciliationService.checkWalletBalances(String(event._id))).ok).toBe(true);
  const raw = await TagWithdrawalRequest.collection.findOne({ _id: new mongoose.Types.ObjectId(res.body.data.id) });
  expect(JSON.stringify(raw)).not.toContain(bank.accountNumber);
  expect(JSON.stringify(raw)).not.toContain('+26878422613');
  expect(res.body.data).not.toHaveProperty('detailsEncrypted');
});

it('refuses requests before event end and with an empty or changed balance', async () => {
  await Event.updateOne({ _id: event._id }, { $set: { endTime: new Date(Date.now() + 864e5) } });
  expect((await post()).status).toBe(409);
  await Event.updateOne({ _id: event._id }, { $set: { endTime: new Date(Date.now() - 1000) } });
  expect((await post({ ...input, expectedAmount: 0 })).status).toBe(400);
  expect((await post({ ...input, expectedAmount: 12344 })).status).toBe(409);
  expect((await Wallet.findById(wallet._id))!.status).toBe('active');
});

it('checks tag registration and prevents selecting another event', async () => {
  expect((await post({ ...input, eventId: String(new mongoose.Types.ObjectId()) })).status).toBe(404);
  await EventTag.updateOne({ eventId: event._id }, { $set: { status: 'retired' } });
  expect((await post()).status).toBe(404);
});

it('deduplicates simultaneous submissions and refuses a second pending request', async () => {
  const rows = await Promise.all([post(), post()]);
  expect(rows.map(r => r.status)).toEqual([200, 200]);
  expect(rows[0]!.body.data.id).toBe(rows[1]!.body.data.id);
  expect(await TagWithdrawalRequest.countDocuments()).toBe(1);
  expect((await post({ ...input, clientTxnId: randomUUID() })).status).toBe(409);
  expect((await post({ ...input, fullName: 'Different Name' })).status).toBe(409);
});

it('accepts a withdrawal after the database recovers from a cached startup initialization failure', async () => {
  const model = TagWithdrawalRequest as typeof TagWithdrawalRequest & { $init: Promise<unknown> };
  const initialized = model.$init;
  model.$init = Promise.reject(new Error('Connection pool was cleared during startup'));
  void model.$init.catch(() => {});
  try {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('pending');
    expect((await post()).body.data.id).toBe(res.body.data.id);
    expect(await TagWithdrawalRequest.countDocuments()).toBe(1);
    expect((await Wallet.findById(wallet._id))!.status).toBe('frozen');
  } finally { model.$init = initialized; }
});

it('surfaces an index failure before reserving funds and allows the same request to retry', async () => {
  const indexes = jest.spyOn(TagWithdrawalRequest, 'createIndexes')
    .mockRejectedValueOnce(new Error('Index storage unavailable'));
  try {
    expect((await post()).status).toBe(500);
    expect((await Wallet.findById(wallet._id))!.status).toBe('active');
    expect(await TagWithdrawalRequest.countDocuments()).toBe(0);
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('pending');
    expect(await TagWithdrawalRequest.countDocuments()).toBe(1);
  } finally { indexes.mockRestore(); }
});

it('requires the private token for tracking and never exposes destination details', async () => {
  const { body } = await post();
  const path = `/public/${body.data.id}/track`;
  expect((await request(app).post(path).set(auth(customer)).send({ token: randomBytes(32).toString('hex'), eventId: String(event._id) })).status).toBe(404);
  const tracked = await request(app).post(path).set(auth(customer)).send({ token: input.trackingToken, eventId: String(event._id) });
  expect(tracked.status).toBe(200);
  expect(tracked.body.data.status).toBe('pending');
  expect(JSON.stringify(tracked.body)).not.toContain(bank.accountNumber);
  expect(tracked.headers['cache-control']).toBe('no-store');
});

it('protects private payout details from other organizers', async () => {
  const { body } = await post();
  expect((await request(app).get('/admin')).status).toBe(401);
  const normal = await seedVendorSessionToken(String(new mongoose.Types.ObjectId()));
  expect((await request(app).get(`/admin/${body.data.id}`).set(auth(normal))).status).toBe(404);
  const details = await request(app).get(`/admin/${body.data.id}`).set(auth());
  expect(details.status).toBe(200);
  expect(details.body.data.details.bank.accountNumber).toBe(bank.accountNumber);
  expect(details.body.data).not.toHaveProperty('detailsEncrypted');
  const list = await request(app).get('/admin?status=pending').set(auth());
  expect(list.body.data.total).toBe(1);
  expect(JSON.stringify(list.body)).not.toContain(bank.accountNumber);
});

it('blocks cash-outs and spending while funds are reserved', async () => {
  await post();
  await expect(WalletService.withdrawCash({ walletId: String(wallet._id), eventId: String(event._id), amount: 100, quotedPayoutAmount: 100,
    recordedBy: 'test', method: 'office_cash', clientTxnId: randomUUID() })).rejects.toThrow(/not active/);
  await expect(WalletService.topUpAtDesk({ walletId: String(wallet._id), eventId: String(event._id), amount: 100,
    method: 'cash', recordedBy: 'test', clientTxnId: randomUUID() })).rejects.toThrow(/not active/);
  expect((await Wallet.findById(wallet._id))!.balance).toBe(12345);
});

it('claims a payout, records payment once and updates the attendee tracking status', async () => {
  const { body } = await post(); const id = body.data.id;
  expect((await decision(id, { status: 'paid', paymentCompleted: true, paymentReference: 'BANK-123' })).status).toBe(409);
  expect((await decision(id, { status: 'processing' })).status).toBe(200);
  expect((await decision(id, { status: 'paid' })).status).toBe(400);
  const otherAdmin = await signAdminSessionToken();
  expect((await decision(id, { status: 'paid', paymentCompleted: true, paymentReference: 'BANK-123' }, otherAdmin)).status).toBe(409);
  const payload = { status: 'paid', paymentCompleted: true, paymentReference: 'BANK-123' };
  const paid = await decision(id, payload);
  expect(paid.status).toBe(200); expect(paid.body.data.status).toBe('paid');
  expect((await decision(id, payload)).status).toBe(200);
  expect((await decision(id, { ...payload, paymentReference: 'OTHER' })).status).toBe(409);
  expect((await Wallet.findById(wallet._id))).toMatchObject({ balance: 0, cashFundedBalance: 0, status: 'closed' });
  expect(await WalletWithdrawal.countDocuments({ walletId: wallet._id, method: 'bank_transfer' })).toBe(1);
  const legs = await LedgerEntry.find({ refType: 'wallet_withdrawal', refId: `tag-request:${id}` }).lean();
  expect(legs).toHaveLength(2); expect(legs.reduce((sum, row) => sum + row.delta, 0)).toBe(0);
  expect((await ReconciliationService.checkWalletBalances(String(event._id))).ok).toBe(true);
  const tracked = await request(app).post(`/public/${id}/track`).set(auth(customer)).send({ token: input.trackingToken, eventId: String(event._id) });
  expect(tracked.body.data).toMatchObject({ status: 'paid', paymentReference: 'BANK-123' });
});

it('releases a rejected balance but keeps the original request as the only request', async () => {
  const { body } = await post();
  expect((await decision(body.data.id, { status: 'rejected', rejectionReason: 'Account details could not be used' })).status).toBe(200);
  expect((await Wallet.findById(wallet._id))).toMatchObject({ status: 'active', balance: 12345 });
  expect(await WalletWithdrawal.countDocuments()).toBe(0);
  expect((await post({ ...input, clientTxnId: randomUUID(), trackingToken: randomBytes(32).toString('hex') })).status).toBe(409);
  expect(await TagWithdrawalRequest.countDocuments()).toBe(1);
});

it('supports manual Eswatini Mobile and bank accounts, but refuses South Africa mobile money', async () => {
  const { bank: _bank, ...base } = input;
  const momo = { ...base, country: 'SZ', method: 'mobile_money', mobileNumber: '+26868123456', provider: 'Eswatini Mobile' };
  expect((await post({ ...momo, country: 'ZA' })).status).toBe(400);
  expect((await post({ ...momo, mobileNumber: '+27712345678' })).status).toBe(400);
  const row = await post(momo); expect(row.status).toBe(200);
  await decision(row.body.data.id, { status: 'rejected', rejectionReason: 'Fixture restart' });
  await EventTag.create({ eventId: event._id, bandUid: '0ae98d37' });
  const otherWallet = await Wallet.create({ eventId: event._id, bandUid: '0ae98d37', currency: 'ZAR' });
  await WalletService.topUpAtDesk({ walletId: String(otherWallet._id), eventId: String(event._id), amount: 12345, method: 'cash', recordedBy: 'test-fixture', clientTxnId: randomUUID() });
  const szBank = await post({ ...input, bandUid: '0ae98d37', country: 'SZ', bank: { ...bank, country: 'Eswatini' }, clientTxnId: randomUUID() });
  expect(szBank.status).toBe(200);
});

it('fails loudly if encryption or abuse-control storage fails, without reserving funds', async () => {
  delete process.env['OPERATOR_PIN_ENCRYPTION_KEY'];
  expect((await post()).status).toBe(500);
  expect((await Wallet.findById(wallet._id))!.status).toBe('active');
  const spy = jest.spyOn(SecurityRateLimitService, 'consume').mockRejectedValueOnce(new Error('Quota store unavailable'));
  expect((await request(app).post('/public/lookup').set(auth(customer)).send({ bandUid: '0ae98d36', eventId: String(event._id) })).status).toBe(500);
  spy.mockRestore();
});

it('requires login for lookup, submission and tracking, and prevents cross-event lookups', async () => {
  expect((await request(app).post('/public/lookup').send({ bandUid: '0ae98d36', eventId: String(event._id) })).status).toBe(401);
  expect((await request(app).post('/public').send(input)).status).toBe(401);
  expect((await request(app).post('/public/000000000000000000000000/track').send({ token: input.trackingToken, eventId: String(event._id) })).status).toBe(401);
  expect((await request(app).post('/public/lookup').set(auth(customer)).send({ bandUid: '0ae98d36', eventId: String(new mongoose.Types.ObjectId()) })).status).toBe(404);
});

it('allows event owners to read payout details but prevents other organizers from reading or changing them', async () => {
  const owner = await seedVendorSessionToken(String(event.vendorId));
  const outsider = await seedVendorSessionToken('other-organizer');
  const { body } = await post();
  const id = body.data.id;
  const list = await request(app).get('/admin').set(auth(owner));
  expect(list.status).toBe(200);
  expect(list.body.data.total).toBe(1);
  expect(list.body.data.items[0]._id).toBe(id);
  const detail = await request(app).get(`/admin/${id}`).set(auth(owner));
  expect(detail.status).toBe(200);
  expect(detail.body.data.status).toBe('pending');
  expect(detail.body.data.details.bank.accountNumber).toBe(bank.accountNumber);
  expect(detail.body.data).not.toHaveProperty('detailsEncrypted');
  expect(JSON.stringify(list.body)).not.toContain(bank.accountNumber);
  expect((await request(app).get('/admin').set(auth(outsider))).body.data.total).toBe(0);
  expect((await request(app).get(`/admin?eventId=${event._id}`).set(auth(outsider))).body.data.total).toBe(0);
  expect((await request(app).get(`/admin/${id}`).set(auth(outsider))).status).toBe(404);
  for (const status of ['processing', 'paid', 'rejected']) {
    expect((await decision(id, { status, paymentReference: 'REF', paymentCompleted: true, rejectionReason: 'Reason' }, outsider)).status).toBe(404);
  }
  expect((await TagWithdrawalRequest.findById(id))!.status).toBe('pending');
  await decision(id, { status: 'processing' });
  const processing = await request(app).get('/admin?status=processing').set(auth(owner));
  expect(processing.body.data.total).toBe(1);
  expect(processing.body.data.items[0].status).toBe('processing');
  expect((await request(app).get('/admin?status=pending').set(auth(owner))).body.data.total).toBe(0);
});

it('requires financial permission for organizer staff and rejects buyer access', async () => {
  const viewer = await seedVendorSessionToken(String(event.vendorId), { permissions: [TicketsPermission.VIEW_REVENUE] });
  const scanner = await seedVendorSessionToken(String(event.vendorId), { permissions: [TicketsPermission.SCAN_TICKETS] });
  const { body } = await post();
  expect((await request(app).get('/admin').set(auth(viewer))).status).toBe(200);
  const view = await request(app).get(`/admin/${body.data.id}`).set(auth(viewer));
  expect(view.status).toBe(200);
  expect(view.body.data).not.toHaveProperty('details');
  expect(JSON.stringify(view.body)).not.toContain(bank.accountNumber);
  for (const token of [scanner, customer]) {
    expect((await request(app).get('/admin').set(auth(token))).status).toBe(403);
    expect((await request(app).get(`/admin/${body.data.id}`).set(auth(token))).status).toBe(403);
  }
  expect((await decision(body.data.id, { status: 'processing' }, viewer)).status).toBe(403);
});


it('searches distinct withdrawal events on the server and scopes options to the organizer', async () => {
  const owner = await seedVendorSessionToken(String(event.vendorId));
  const outsider = await seedVendorSessionToken('event-picker-outsider');
  const { body } = await post();
  const source = (await TagWithdrawalRequest.findById(body.data.id).select('+detailsEncrypted +trackingHash +inputHash').lean())!;
  const otherEventId = new mongoose.Types.ObjectId();
  await TagWithdrawalRequest.create({ ...source, _id: new mongoose.Types.ObjectId(), walletId: new mongoose.Types.ObjectId() });
  await TagWithdrawalRequest.create({ ...source, _id: new mongoose.Types.ObjectId(), walletId: new mongoose.Types.ObjectId(), eventId: otherEventId, eventName: 'Other festival [special]' });
  const options = await request(app).get('/admin/events').set(auth(owner));
  expect(options.status).toBe(200);
  expect(options.body.data).toEqual([{ id: String(event._id), name: event.name }]);
  expect((await request(app).get('/admin/events').set(auth(outsider))).body.data).toEqual([]);
  const searched = await request(app).get('/admin/events').query({ search: '[special]' }).set(auth());
  expect(searched.body.data).toEqual([{ id: String(otherEventId), name: 'Other festival [special]' }]);
  expect((await request(app).get('/admin/events').query({ search: 'NOT FOUND' }).set(auth())).body.data).toEqual([]);
  expect((await request(app).get('/admin/events').set(auth(customer))).status).toBe(403);
  expect((await request(app).get('/admin/events').query({ search: 'x'.repeat(121) }).set(auth())).status).toBe(400);
  const filtered = await request(app).get('/admin').query({ eventId: String(event._id), status: 'pending', search: 'Withdrawal' }).set(auth());
  expect(filtered.body.data.total).toBe(2);
  expect(filtered.body.data.items.every((row: any) => row.eventId === String(event._id))).toBe(true);
});

it('limits event options on the server while searches can find events beyond the first page', async () => {
  const { body } = await post();
  const source = (await TagWithdrawalRequest.findById(body.data.id).select('+detailsEncrypted +trackingHash +inputHash').lean())!;
  await TagWithdrawalRequest.insertMany(Array.from({ length: 25 }, (_, i) => ({ ...source,
    _id: new mongoose.Types.ObjectId(), walletId: new mongoose.Types.ObjectId(), eventId: new mongoose.Types.ObjectId(), eventName: `Festival ${String(i).padStart(2, '0')}` })));
  const options = await request(app).get('/admin/events').set(auth());
  expect(options.body.data).toHaveLength(20);
  const searched = await request(app).get('/admin/events').query({ search: 'Festival 24' }).set(auth());
  expect(searched.body.data).toHaveLength(1);
  expect(searched.body.data[0].name).toBe('Festival 24');
});


it('lets an organizer claim and pay its own withdrawal exactly once, keeping payment details available', async () => {
  const owner = await seedVendorSessionToken(String(event.vendorId));
  const { body } = await post();
  const id = body.data.id;
  expect((await decision(id, { status: 'processing' }, owner)).status).toBe(200);
  const details = await request(app).get(`/admin/${id}`).set(auth(owner));
  expect(details.body.data).toMatchObject({ status: 'processing', processingBy: String(event.vendorId), details: { bank } });
  // Another processor must not claim, pay or release money assigned to this owner.
  for (const status of ['processing', 'paid', 'rejected']) {
    expect((await decision(id, { status, paymentCompleted: true, paymentReference: 'OTHER', rejectionReason: 'Other' })).status).toBe(409);
  }
  const payment = { status: 'paid', paymentCompleted: true, paymentReference: 'OWNER-BANK-123' };
  expect((await decision(id, payment, owner)).status).toBe(200);
  expect((await decision(id, payment, owner)).status).toBe(200);
  expect(await WalletWithdrawal.countDocuments({ walletId: wallet._id })).toBe(1);
  expect((await Wallet.findById(wallet._id))).toMatchObject({ balance: 0, status: 'closed' });
  expect((await ReconciliationService.checkWalletBalances(String(event._id))).ok).toBe(true);
  const paidDetails = await request(app).get(`/admin/${id}`).set(auth(owner));
  expect(paidDetails.body.data.details.bank.accountNumber).toBe(bank.accountNumber);
  const outsider = await seedVendorSessionToken('paid-replay-outsider');
  expect((await decision(id, payment, outsider)).status).toBe(404);
  const tracked = await request(app).post(`/public/${id}/track`).set(auth(customer)).send({ token: input.trackingToken, eventId: String(event._id) });
  expect(tracked.body.data).toMatchObject({ status: 'paid', paymentReference: 'OWNER-BANK-123' });
});

it('lets an organizer reject its own request and releases the reserved balance', async () => {
  const owner = await seedVendorSessionToken(String(event.vendorId));
  const { body } = await post();
  const id = body.data.id;
  expect((await decision(id, { status: 'processing' }, owner)).status).toBe(200);
  expect((await decision(id, { status: 'rejected', rejectionReason: 'Incorrect account details' }, owner)).status).toBe(200);
  expect((await Wallet.findById(wallet._id))).toMatchObject({ balance: 12345, status: 'active' });
  expect(await WalletWithdrawal.countDocuments()).toBe(0);
});

it('checks event ownership again before a claimed request is updated', async () => {
  const owner = await seedVendorSessionToken(String(event.vendorId));
  const { body } = await post();
  const id = body.data.id;
  expect((await decision(id, { status: 'processing' }, owner)).status).toBe(200);
  await Event.updateOne({ _id: event._id }, { $set: { vendorId: new mongoose.Types.ObjectId() } });
  expect((await request(app).get(`/admin/${id}`).set(auth(owner))).status).toBe(404);
  expect((await decision(id, { status: 'paid', paymentCompleted: true, paymentReference: 'CHANGED-OWNER' }, owner)).status).toBe(404);
  expect((await Wallet.findById(wallet._id))).toMatchObject({ balance: 12345, status: 'frozen' });
  expect(await WalletWithdrawal.countDocuments()).toBe(0);
});

it('disables new requests for one event while preserving existing tracking', async () => {
  const created = await post();
  expect(created.status).toBe(200);
  expect((await request(app).get(`/events/${event._id}`)).body.data.tagWithdrawalsEnabled).toBe(true);
  expect((await request(app).put(`/admin/events/${event._id}/setting`).set(auth()).send({ enabled: false })).status).toBe(200);
  expect((await request(app).get(`/events/${event._id}`)).body.data.tagWithdrawalsEnabled).toBe(false);
  const lookup = await request(app).post('/public/lookup').set(auth(customer)).send({ bandUid: input.bandUid, eventId: input.eventId });
  expect(lookup.body.data).toMatchObject({ eligible: false, reason: 'A withdrawal has already been requested for this tag. Use your tracking link or contact Carrot support.' });
  expect((await post({ ...input, clientTxnId: randomUUID() })).status).toBe(409);
  expect((await request(app).post(`/public/${created.body.data.id}/track`).set(auth(customer)).send({ token: input.trackingToken, eventId: input.eventId })).status).toBe(200);
});

it('snapshots the withdrawal fee and net payout, then preserves them when the setting changes', async () => {
  await Event.updateOne({ _id: event._id }, { $set: { withdrawalFee: { type: 'fixed', value: 250 } } });
  const quote = await request(app).post('/public/lookup').set(auth(customer)).send({ eventId: String(event._id), bandUid: '0ae98d36' });
  expect(quote.body.data).toMatchObject({ balance: 12345, feeAmount: 250, payoutAmount: 12095 });
  expect((await post()).status).toBe(409);
  expect((await Wallet.findById(wallet._id))!.status).toBe('active');
  const created = await post({ ...input, expectedPayoutAmount: 12095 });
  expect(created.status).toBe(200);
  expect(created.body.data).toMatchObject({ amount: 12345, feeAmount: 250, payoutAmount: 12095 });
  const id = created.body.data.id;
  await Event.updateOne({ _id: event._id }, { $set: { withdrawalFee: { type: 'fixed', value: 1000 } } });
  expect((await decision(id, { status: 'processing' })).status).toBe(200);
  const paid = await decision(id, { status: 'paid', paymentCompleted: true, paymentReference: 'FEE-TEST' });
  expect(paid.status).toBe(200);
  expect(paid.body.data).toMatchObject({ feeAmount: 250, payoutAmount: 12095 });
  expect(await WalletWithdrawal.findOne({ walletId: wallet._id }).lean()).toMatchObject({ amount: 12345, feeAmount: 250, payoutAmount: 12095 });
  const legs = await LedgerEntry.find({ refType: 'wallet_withdrawal', refId: `tag-request:${id}` }).lean();
  expect(legs).toHaveLength(3); expect(legs.reduce((n, row) => n + row.delta, 0)).toBe(0);
  expect((await ReconciliationService.checkWalletBalances(String(event._id))).ok).toBe(true);
});
it('refuses a withdrawal whose fee consumes the balance, without freezing it', async () => {
  await Event.updateOne({ _id: event._id }, { $set: { withdrawalFee: { type: 'percentage', value: 100 } } });
  const quote = await request(app).post('/public/lookup').set(auth(customer)).send({ eventId: String(event._id), bandUid: '0ae98d36' });
  expect(quote.body.data).toMatchObject({ eligible: false, payoutAmount: 0 });
  expect((await post()).status).toBe(400);
  expect((await Wallet.findById(wallet._id))!.status).toBe('active');
});

it('archives historical duplicates without losing evidence and enforces one payable request in the database', async () => {
  const created = await post();
  await decision(created.body.data.id, { status: 'rejected', rejectionReason: 'Fixture rejection' });
  const source = await TagWithdrawalRequest.collection.findOne({ _id: new mongoose.Types.ObjectId(created.body.data.id) });
  const legacy: any = { ...source, _id: new mongoose.Types.ObjectId(), clientTxnId: randomUUID(), createdAt: new Date(Date.now() + 1000) };
  delete legacy.canonical;
  await TagWithdrawalRequest.collection.insertOne(legacy);
  expect(await migrateTagWithdrawalDedup()).toMatchObject({ wallets: 1, archived: 1 });
  const archived = await TagWithdrawalRequest.findById(legacy._id);
  expect(archived).toMatchObject({ canonical: false, active: false });
  expect(String(archived!.duplicateOf)).toBe(created.body.data.id);
  expect((await request(app).get('/admin').set(auth())).body.data.total).toBe(1);
  expect((await decision(String(legacy._id), { status: 'processing' })).status).toBe(409);
  await expect(TagWithdrawalRequest.create({ ...legacy, _id: new mongoose.Types.ObjectId(), clientTxnId: randomUUID(), canonical: true })).rejects.toMatchObject({ code: 11000 });
  expect((await migrateTagWithdrawalDedup()).archived).toBe(0);
  expect(await TagWithdrawalRequest.countDocuments()).toBe(2);
});
