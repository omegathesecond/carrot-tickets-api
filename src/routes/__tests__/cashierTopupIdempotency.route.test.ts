import { CashDeskService } from '@services/cashDesk.service';
import { OrganizerCashlessService } from '@services/organizerCashless.service';
import { ReconciliationService } from '@services/reconciliation.service';
// api/src/routes/__tests__/cashierTopupIdempotency.route.test.ts
//
// A POS retry carries the same clientTxnId; a retry that carries a DIFFERENT
// amount is not a retry, it is a second, contradictory instruction. Answering
// it with the original outcome (200, first amount) tells the cashier "done"
// while the wallet holds something else. The desk gets a 409 it can act on.
import request from 'supertest';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import app from '@/app';
import { connectLedgerTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { enrolTags } from '@/__tests__/helpers/eventTags';
import { Cashier } from '@models/cashier.model';
import { Event } from '@models/event.model';
import { Wallet } from '@models/wallet.model';
import { WalletTopup } from '@models/walletTopup.model';
import { WalletWithdrawal } from '@models/walletWithdrawal.model';
import { WalletService } from '@services/wallet.service';
import { EventStatus } from '@interfaces/event.interface';
import { CashierPermission, CASHIER_PERMISSIONS } from '@interfaces/cashier.interface';

const JWT_SECRET = process.env['JWT_SECRET'] || 'your-secret-key';
const TAG = '04a22b1c';

beforeAll(connectLedgerTestDb, 60000);
afterEach(clearTestDb);
afterAll(disconnectTestDb);

let __loginCodeSeq = 800;

async function seedDesk(grants = ['topup_cash', 'topup_card', 'withdraw_cash']) {
  const vendorId = new mongoose.Types.ObjectId();
  const future = new Date(Date.now() + 7 * 864e5);
  const event = await Event.create({
    vendorId, name: 'Fest', venue: 'V', eventDate: future, startTime: future, endTime: future,
    status: EventStatus.PUBLISHED, cashless: true, ticketTypes: [],
  });
  const cashier = await Cashier.create({
    fullName: 'Nomsa', loginCode: `4KZ${__loginCodeSeq++}`, pin: '222222',
    scope: 'organizer', vendorId, eventId: event._id, grants,
  });
  const wallet = await WalletService.ensureWalletForTicket({
    ticketId: String(new mongoose.Types.ObjectId()), eventId: String(event._id),
  });
  await enrolTags(event._id, TAG);
  await WalletService.bindBand(String(wallet._id), TAG, 'desk');
  const token = jwt.sign({
    scope: 'cashier', userType: 'cashier', cashierId: String(cashier._id), role: 'cashier',
    permissions: CASHIER_PERMISSIONS, isSuperAdmin: false, fullName: 'Nomsa',
    vendorId: String(vendorId), eventId: String(event._id),
  }, JWT_SECRET);
  return { eventId: String(event._id), wallet, token, cashier };
}

it('POST /topup: 409s a reused clientTxnId with a different amount; same amount replays', async () => {
  const { eventId, wallet, token } = await seedDesk();
  const post = (amount: number) => request(app).post('/api/cashier/topup')
    .set('Authorization', `Bearer ${token}`).send({ method: 'cash', bandUid: TAG, eventId, amount, clientTxnId: 'tu-1' });

  expect((await post(500)).status).toBe(200);

  const mismatch = await post(900);
  expect(mismatch.status).toBe(409);
  expect(mismatch.body.message).toMatch(/clientTxnId already used with a different amount/);

  const replay = await post(500);
  expect(replay.status).toBe(200);
  expect(replay.body.data.newBalance).toBe(500);
  expect((await Wallet.findById(wallet._id))!.balance).toBe(500);
  expect(await WalletTopup.countDocuments({ walletId: wallet._id })).toBe(1);
});

it('POST /withdraw: 409s a reused clientTxnId with a different amount; same amount replays', async () => {
  const { eventId, wallet, token } = await seedDesk();
  await WalletService.topUpAtDesk({ method: 'cash', walletId: String(wallet._id), eventId, amount: 1000, recordedBy: 'seed', clientTxnId: 'seed' });
  const post = (amount: number) => request(app).post('/api/cashier/withdraw')
    .set('Authorization', `Bearer ${token}`).send({ bandUid: TAG, eventId, amount, quotedPayoutAmount: amount, clientTxnId: 'wd-1' });

  expect((await post(300)).status).toBe(200);

  const mismatch = await post(400);
  expect(mismatch.status).toBe(409);
  expect(mismatch.body.message).toMatch(/clientTxnId already used with a different amount/);

  const replay = await post(300);
  expect(replay.status).toBe(200);
  expect(replay.body.data.newBalance).toBe(700);
  expect((await Wallet.findById(wallet._id))!.balance).toBe(700);
  expect(await WalletWithdrawal.countDocuments({ walletId: wallet._id })).toBe(1);
});

it('requires Cash or Card on every request and records card-machine reloads', async () => {
  const { eventId, wallet, token } = await seedDesk();
  const body = { bandUid: TAG, eventId, amount: 500, clientTxnId: 'card-record' };
  const post = (payload: object) => request(app).post('/api/cashier/topup').set('Authorization', `Bearer ${token}`).send(payload);
  expect((await post(body)).status).toBe(400);
  expect((await post({ ...body, method: 'other' })).status).toBe(400);
  const first = await post({ ...body, method: 'card' });
  expect(first.status).toBe(200);
  expect(first.body.data.method).toBe('card');
  expect((await Wallet.findById(wallet._id))!.cashFundedBalance).toBe(0);
  const replay = await post({ ...body, method: 'card' });
  expect(replay.status).toBe(200);
  const changed = await post({ ...body, method: 'cash' });
  expect(changed.status).toBe(409);
  expect(changed.body.message).toMatch(/different payment method/);
  expect((await Wallet.findById(wallet._id))!.balance).toBe(500);
  // A different reload must supply its own method again.
  expect((await post({ ...body, clientTxnId: 'next' })).status).toBe(400);
});


it('cash-only access refuses card and withdrawals without changing money', async () => {
  const {eventId, wallet, token} = await seedDesk(['topup_cash']);
  const post = (method: string) => request(app).post('/api/cashier/topup').set('Authorization', `Bearer ${token}`)
    .send({method, eventId, bandUid: TAG, amount: 500, clientTxnId: method});
  expect((await post('card')).status).toBe(403);
  expect((await post('cash')).status).toBe(200);
  expect((await request(app).post('/api/cashier/withdraw').set('Authorization', `Bearer ${token}`)
    .send({eventId, bandUid: TAG, amount: 100, clientTxnId: 'denied'})).status).toBe(403);
  expect((await Wallet.findById(wallet._id))!.balance).toBe(500);
  expect(await WalletWithdrawal.countDocuments()).toBe(0);
  expect(await WalletTopup.countDocuments()).toBe(1);
});

it('admin grant additions and revocations take effect for the same existing token', async () => {
  const {eventId, wallet, token, cashier} = await seedDesk(['topup_cash']);
  const post = (method: string, id: string) => request(app).post('/api/cashier/topup').set('Authorization', `Bearer ${token}`)
    .send({method, eventId, bandUid: TAG, amount: 500, clientTxnId: id});
  await Cashier.updateOne({_id:cashier._id}, {$set:{grants:['topup_card']}});
  expect((await post('cash', 'denied')).status).toBe(403);
  expect((await post('card', 'allowed')).status).toBe(200);
  const events = await request(app).get('/api/cashier/events').set('Authorization', `Bearer ${token}`);
  expect(events.body.data.permissions).toContain(CashierPermission.CARD_TOPUP);
  expect(events.body.data.permissions).not.toContain(CashierPermission.CASH_TOPUP);
  await Cashier.updateOne({_id:cashier._id}, {$set:{grants:[]}});
  expect((await post('card', 'revoked')).status).toBe(403);
  expect((await Wallet.findById(wallet._id))!.balance).toBe(500);
});

it('a legacy permissive token cannot grant an unconfigured cashier money access', async()=> {
  const {eventId, wallet, cashier} = await seedDesk([]);
  const token = jwt.sign({scope:'cashier', cashierId:String(cashier._id), permissions:Object.values(CashierPermission)}, JWT_SECRET);
  expect((await request(app).post('/api/cashier/topup').set('Authorization', `Bearer ${token}`)
    .send({method:'cash', eventId, bandUid:TAG, amount:500, clientTxnId:'old'})).status).toBe(403);
  expect((await Wallet.findById(wallet._id))!.balance).toBe(0);
  expect(await WalletTopup.countDocuments()).toBe(0);
});


it('shares the cashier lookup between permission and event checks within each HTTP request', async()=>{
  const {token,cashier} = await seedDesk(['topup_cash']);
  const read = jest.spyOn(Cashier, 'findById');
  try {
    expect((await request(app).get('/api/cashier/events').set('Authorization', `Bearer ${token}`)).status).toBe(200);
    expect(read).toHaveBeenCalledTimes(1);
    await Cashier.updateOne({_id:cashier._id}, {$set:{grants:['topup_card']}});
    const changed = await request(app).get('/api/cashier/events').set('Authorization', `Bearer ${token}`);
    expect(changed.body.data.permissions).toContain(CashierPermission.CARD_TOPUP);
    expect(changed.body.data.permissions).not.toContain(CashierPermission.CASH_TOPUP);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {read.mockRestore();}
});

it.each([
  ['deltapay', 'topup_deltapay', CashierPermission.DELTAPAY_TOPUP],
  ['mobile_money', 'topup_mobile_money', CashierPermission.MOBILE_MONEY_TOPUP],
])('records %s only with its own live grant, without changing the cash/card contract', async (method, grant, permission) => {
  const { eventId, wallet, token, cashier } = await seedDesk();
  const body = { method, bandUid: TAG, eventId, amount: 500, clientTxnId: 'external-1' };
  const post = () => request(app).post('/api/cashier/topup').set('Authorization', `Bearer ${token}`).send(body);
  await post().expect(403); // Neither existing money grant authorizes this method.
  expect((await Wallet.findById(wallet._id))!.balance).toBe(0);
  expect(await WalletTopup.countDocuments()).toBe(0);
  await Cashier.updateOne({ _id: cashier._id }, { $set: { grants: [grant, 'topup_cash', 'topup_card'] } });
  const first = await post().expect(200);
  expect(first.body.data).toMatchObject({ method, newBalance: 500 });
  await post().expect(200);
  expect(await WalletTopup.countDocuments()).toBe(1);
  const events = await request(app).get('/api/cashier/events').set('Authorization', `Bearer ${token}`).expect(200);
  expect(events.body.data.permissions).toContain(permission);
  expect((await Wallet.findById(wallet._id))!.cashFundedBalance).toBe(0);
  await request(app).post('/api/cashier/topup').set('Authorization', `Bearer ${token}`)
    .send({ ...body, method: 'card' }).expect(409);
  await Cashier.updateOne({ _id: cashier._id }, { $set: { grants: ['topup_cash', 'topup_card'] } });
  await post().expect(403);
  expect((await Wallet.findById(wallet._id))!.balance).toBe(500);
});

it('keeps shipped POS history cash/card-only and exposes full history on the new endpoint', async () => {
  const { eventId, wallet, token, cashier } = await seedDesk(['topup_cash', 'topup_card', 'topup_deltapay', 'topup_mobile_money']);
  for (const [method, amount] of [['cash', 500], ['card', 700], ['deltapay', 1100], ['mobile_money', 1300]] as const) {
    const res = await request(app).post('/api/cashier/topup').set('Authorization', `Bearer ${token}`)
      .send({ method, bandUid: TAG, eventId, amount, clientTxnId: method }).expect(200);
    // Shipped APK's charge parser still receives the same required numeric field.
    expect(Number.isInteger(res.body.data.newBalance)).toBe(true);
  }
  const get = (path: string) => request(app).get(`/api/cashier/${path}?eventId=${eventId}`).set('Authorization', `Bearer ${token}`);
  const old = (await get('transactions').expect(200)).body.data;
  expect(new Set(old.transactions.map((t: any) => t.method))).toEqual(new Set(['cash', 'card']));
  expect(old.summary).toMatchObject({ cashTopups: 500, cardTopups: 700, toppedUp: 1200, count: 2 });
  const limited = (await request(app).get(`/api/cashier/transactions?eventId=${eventId}&limit=1`).set('Authorization', `Bearer ${token}`).expect(200)).body.data;
  expect(limited.transactions).toHaveLength(1);
  expect(['cash', 'card']).toContain(limited.transactions[0].method);
  expect(limited.summary.toppedUp).toBeGreaterThan(0);
  const full = (await get('transactions/all-methods').expect(200)).body.data;
  expect(new Set(full.transactions.map((t: any) => t.method))).toEqual(new Set(['cash', 'card', 'deltapay', 'mobile_money']));
  expect(full.summary).toMatchObject({ cashTopups: 500, cardTopups: 700, deltapayTopups: 1100, mobileMoneyTopups: 1300, toppedUp: 3600, count: 4 });
  const desk = (await get('cash-desk').expect(200)).body.data;
  expect(desk).toMatchObject({ cashTopups: 500, cardTopups: 700, deltapayTopups: 1100, mobileMoneyTopups: 1300, cashOnHand: 500 });
  const balance = await request(app).get(`/api/cashier/balance?eventId=${eventId}&bandUid=${TAG}`).set('Authorization', `Bearer ${token}`).expect(200);
  expect(balance.body.data.balance).toBe(3600);
  expect((await Wallet.findById(wallet._id))!.cashFundedBalance).toBe(500);
  // The new endpoint retains existing actor isolation, rather than opening event-wide access.
  const other = await seedDesk();
  const unrelated = await request(app).get(`/api/cashier/transactions/all-methods?eventId=${eventId}`).set('Authorization', `Bearer ${other.token}`).expect(200);
  expect(unrelated.body.data.transactions).toHaveLength(0);
  expect(String(cashier._id)).not.toBe(String(other.cashier._id));
});

it('quotes a tiered cash-out, refuses stale payouts and records the exact cash handed over', async () => {
  const { eventId, wallet, token, cashier } = await seedDesk();
  await WalletService.topUpAtDesk({ method: 'cash', walletId: String(wallet._id), eventId, amount: 10000, recordedBy: String(cashier._id), recordedByType: 'Cashier', clientTxnId: 'fee-seed' });
  await Event.updateOne({ _id: eventId }, { $set: { withdrawalFee: { type: 'tiered', tiers: [{ min: 0, max: 5000, fee: 100 }, { min: 5000, max: null, fee: 250 }] } } });
  const post = (body: object) => request(app).post('/api/cashier/withdraw').set('Authorization', `Bearer ${token}`).send({ bandUid: TAG, eventId, amount: 5000, ...body });
  const quote = await post({ quoteOnly: true });
  expect(quote.status).toBe(200);
  expect(quote.body.data).toEqual({ amount: 5000, feeAmount: 250, payoutAmount: 4750 });
  expect(await WalletWithdrawal.countDocuments()).toBe(0);
  expect((await post({ clientTxnId: 'fee-cashout' })).status).toBe(400);
  expect((await post({ clientTxnId: 'fee-cashout', quotedPayoutAmount: 4900 })).status).toBe(409);
  expect((await Wallet.findById(wallet._id))!.balance).toBe(10000);
  const paid = await post({ clientTxnId: 'fee-cashout', quotedPayoutAmount: 4750 });
  expect(paid.status).toBe(200);
  expect(paid.body.data).toMatchObject({ amount: 5000, feeAmount: 250, payoutAmount: 4750, newBalance: 5000 });
  expect(await CashDeskService.totals(eventId, String(cashier._id))).toMatchObject({ cashWithdrawals: 4750, cashOnHand: 5250 });
  expect(await OrganizerCashlessService.summary(eventId)).toMatchObject({ withdrawn: 5000, withdrawalFees: 250, withdrawalPayouts: 4750 });
  expect((await OrganizerCashlessService.transactions({ eventId, type: 'withdrawal' })).transactions[0]).toMatchObject({ amount: 5000, feeAmount: 250, payoutAmount: 4750 });
  expect(await ReconciliationService.checkInvariant(eventId)).toMatchObject({ ok: true, organizerOwed: 250 });
  await Event.updateOne({ _id: eventId }, { $set: { withdrawalFee: { type: 'fixed', value: 999 } } });
  const replay = await post({ clientTxnId: 'fee-cashout', quotedPayoutAmount: 4750 });
  expect(replay.status).toBe(200); expect(replay.body.data.payoutAmount).toBe(4750);
  expect(await WalletWithdrawal.countDocuments()).toBe(1);
});

it('refuses cashier quotes and cash-outs on an active withdrawal-blocked wallet', async () => {
  const { eventId, wallet, token, cashier } = await seedDesk();
  await WalletService.topUpAtDesk({ method: 'cash', walletId: String(wallet._id), eventId, amount: 10000,
    recordedBy: String(cashier._id), recordedByType: 'Cashier', clientTxnId: 'preload' });
  await Wallet.updateOne({ _id: wallet._id }, { $set: { withdrawalBlockedAt: new Date() } });
  for (const body of [{ quoteOnly: true }, { clientTxnId: 'restricted', quotedPayoutAmount: 5000 }]) {
    const res = await request(app).post('/api/cashier/withdraw').set('Authorization', `Bearer ${token}`)
      .send({ eventId, bandUid: TAG, amount: 5000, ...body });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/disabled for this tag/);
  }
  expect(await WalletWithdrawal.countDocuments()).toBe(0);
  expect(await Wallet.findById(wallet._id)).toMatchObject({ status: 'active', balance: 10000 });
});
