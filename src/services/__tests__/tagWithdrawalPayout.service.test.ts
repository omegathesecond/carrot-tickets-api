import { randomBytes, randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { connectLedgerTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { Event } from '@models/event.model';
import { EventTag } from '@models/eventTag.model';
import { Wallet } from '@models/wallet.model';
import { WalletWithdrawal } from '@models/walletWithdrawal.model';
import { TagWithdrawalRequest } from '@models/tagWithdrawalRequest.model';
import { WalletService } from '@services/wallet.service';
import { ReconciliationService } from '@services/reconciliation.service';
import { TagWithdrawalService } from '@services/tagWithdrawal.service';
import { TagWithdrawalPayoutService, assertWithdrawalResult, withdrawalReference } from '@services/tagWithdrawalPayout.service';
import { YeboPayClient, YeboPayDisbursement } from '@services/payments/yebopay.client';

let event: any, wallet: any, input: any;
let remote: YeboPayDisbursement | null;
let send: jest.SpyInstance;
const response = (id: string, status: 'PENDING' | 'SUCCEEDED' | 'FAILED' = 'SUCCEEDED'): YeboPayDisbursement => ({
  id: 'disb-test', status, amount: '120.95', currency: 'SZL', channel: 'SZ.MTN_MOMO', payee_msisdn: '+26878422613', livemode: true,
  external_ref: 'mtn-attempt', operator_reference: 'mtn-confirmed', failure_code: null, failure_reason: null,
  metadata: { source: 'carrot_tickets', purpose: 'after_event_withdrawal', withdrawal_id: id, event_id: String(event._id) },
});
async function due(id: string) { await TagWithdrawalRequest.updateOne({ _id: id }, { $set: { nextCheckAt: new Date(0), leaseUntil: new Date(0) } }); }
beforeAll(connectLedgerTestDb, 60000);
afterAll(disconnectTestDb);
afterEach(async () => { jest.restoreAllMocks(); await clearTestDb(); });
beforeEach(async () => {
  process.env['OPERATOR_PIN_ENCRYPTION_KEY'] = Buffer.alloc(32, 6).toString('base64');
  const past = new Date(Date.now() - 86400_000);
  event = await Event.create({ vendorId: new mongoose.Types.ObjectId(), name: 'After-event MTN test', venue: 'Test',
    eventDate: past, startTime: past, endTime: past, cashless: true, tagWithdrawalsEnabled: true,
    currency: 'SZL', withdrawalFee: { type: 'fixed', value: 250 } });
  await EventTag.create({ eventId: event._id, bandUid: '0ae98d36' });
  wallet = await Wallet.create({ eventId: event._id, bandUid: '0ae98d36', currency: 'ZAR' });
  await WalletService.topUpAtDesk({ walletId: String(wallet._id), eventId: String(event._id), amount: 12345,
    method: 'cash', recordedBy: 'test', clientTxnId: randomUUID() });
  input = { eventId: String(event._id), bandUid: '0ae98d36', expectedAmount: 12345, expectedPayoutAmount: 12095,
    country: 'SZ', method: 'mobile_money', provider: 'MTN MoMo', mobileNumber: '+26878422613',
    fullName: 'Test Attendee', contactPhone: '+26878422613', clientTxnId: randomUUID(), trackingToken: randomBytes(32).toString('hex') };
  remote = null;
  jest.spyOn(YeboPayClient.prototype, 'assertWithdrawalsReady').mockResolvedValue(undefined);
  jest.spyOn(YeboPayClient.prototype, 'findDisbursement').mockImplementation(async () => remote);
  jest.spyOn(YeboPayClient.prototype, 'getDisbursement').mockImplementation(async () => {
    if (!remote) throw new Error('No transfer');
    return remote;
  });
  send = jest.spyOn(YeboPayClient.prototype, 'sendWithdrawal').mockImplementation(async p => {
    remote = response(p.withdrawalId);
    return remote;
  });
});

it('sends only the net amount in major units and closes the reserved wallet exactly once', async () => {
  const row = await TagWithdrawalService.request(input, 'buyer-test');
  expect(row).toMatchObject({ status: 'paid', amount: 12345, feeAmount: 250, payoutAmount: 12095, paymentReference: 'mtn-confirmed' });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ amount: 120.95, msisdn: '+26878422613', reference: withdrawalReference(row.id) }));
  expect(await Wallet.findById(wallet._id)).toMatchObject({ balance: 0, status: 'closed' });
  expect(await WalletWithdrawal.countDocuments()).toBe(1);
  expect((await ReconciliationService.checkWalletBalances(String(event._id))).ok).toBe(true);
  await TagWithdrawalPayoutService.reconcileNotification({ id: remote!.id, metadata: remote!.metadata });
  const replay = await TagWithdrawalService.request(input, 'buyer-test');
  expect(replay.id).toBe(row.id);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await WalletWithdrawal.countDocuments()).toBe(1);
});

it('queues the same request for manual payment when readiness fails before sending', async () => {
  jest.spyOn(YeboPayClient.prototype, 'assertWithdrawalsReady').mockRejectedValue(new Error('Payout credits need attention'));
  const result = await TagWithdrawalService.request(input, 'buyer');
  expect(result.status).toBe('processing');
  expect(await Wallet.findById(wallet._id)).toMatchObject({ status: 'frozen', balance: 12345 });
  const stored = await TagWithdrawalRequest.findById(result.id);
  expect(stored!.manualHandoffReason).toBe('Payout credits need attention');
  expect(stored!.manualHandoffAt).toBeInstanceOf(Date);
  expect(send).not.toHaveBeenCalled();
});

it('refuses before-event withdrawals and an MTN destination from another provider range', async () => {
  await Event.updateOne({ _id: event._id }, { $set: { endTime: new Date(Date.now() + 86400_000) } });
  await expect(TagWithdrawalService.request(input, 'buyer')).rejects.toThrow('after the event');
  await expect(TagWithdrawalService.request({ ...input, mobileNumber: '+26868123456' }, 'buyer')).rejects.toThrow('MTN MoMo number');
  expect(send).not.toHaveBeenCalled();
});

it('concurrent requests and workers make one provider transfer', async () => {
  const results = await Promise.allSettled([TagWithdrawalService.request(input, 'buyer'), TagWithdrawalService.request(input, 'buyer')]);
  expect(results.some(r => r.status === 'fulfilled')).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await TagWithdrawalRequest.countDocuments()).toBe(1);
  expect(await WalletWithdrawal.countDocuments()).toBe(1);
});

it('recovers an accepted transfer after a lost POST response without sending again', async () => {
  send.mockImplementationOnce(async p => { remote = response(p.withdrawalId); throw new Error('Connection lost after MTN accepted'); });
  const row = await TagWithdrawalService.request(input, 'buyer');
  expect(row.status).toBe('processing');
  expect(row.statusMessage).toMatch(/taking a little longer/);
  expect(await Wallet.findById(wallet._id)).toMatchObject({ status: 'frozen', balance: 12345 });
  await due(row.id);
  await TagWithdrawalPayoutService.process(row.id);
  expect((await TagWithdrawalRequest.findById(row.id))!.status).toBe('paid');
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps a timeout reserved and settles a later success without minting a fresh reference', async () => {
  send.mockImplementationOnce(async p => { remote = { ...response(p.withdrawalId, 'FAILED'), failure_code: 'PAYER_TIMEOUT' }; return remote; });
  const row = await TagWithdrawalService.request(input, 'buyer');
  expect(row.status).toBe('processing');
  expect(row.statusMessage).toMatch(/taking a little longer/);
  await expect(TagWithdrawalService.transition(row.id, 'rejected', 'admin', { rejectionReason: 'try again' }, null)).rejects.toThrow('managed by YeboPay');
  expect(await WalletWithdrawal.countDocuments()).toBe(0);
  remote = { ...remote!, status: 'SUCCEEDED', failure_code: null };
  await due(row.id);
  await TagWithdrawalPayoutService.process(row.id);
  expect((await TagWithdrawalRequest.findById(row.id))!.status).toBe('paid');
  expect(send).toHaveBeenCalledTimes(1);
});

it('never hands over a lost-response transfer when a later recovery lookup fails', async () => {
  send.mockImplementationOnce(async () => { throw new Error('Send outcome unknown'); });
  const row = await TagWithdrawalService.request(input, 'buyer');
  jest.spyOn(YeboPayClient.prototype, 'findDisbursement').mockRejectedValue(new Error('Recovery lookup unavailable'));
  await due(row.id);
  await TagWithdrawalPayoutService.process(row.id);
  const stored = await TagWithdrawalRequest.findById(row.id);
  expect(stored!.status).toBe('processing');
  expect(stored!.manualHandoffAt).toBeUndefined();
  expect(await Wallet.findById(wallet._id)).toMatchObject({ status: 'frozen', balance: 12345 });
  expect(send).toHaveBeenCalledTimes(1);
});

it('hands a definite failure to manual without releasing or paying the balance', async () => {
  send.mockImplementationOnce(async p => { remote = { ...response(p.withdrawalId, 'FAILED'), failure_code: 'PAYEE_NOT_FOUND', failure_reason: 'MTN recipient not found' }; return remote; });
  const row = await TagWithdrawalService.request(input, 'buyer');
  expect(row.status).toBe('processing');
  expect((await TagWithdrawalRequest.findById(row.id))!.manualHandoffReason).toBe('MTN recipient not found');
  expect(await Wallet.findById(wallet._id)).toMatchObject({ status: 'frozen', balance: 12345 });
  expect(await WalletWithdrawal.countDocuments()).toBe(0);
  await TagWithdrawalPayoutService.sweep();
  await TagWithdrawalPayoutService.reconcileNotification({ id: remote!.id, metadata: remote!.metadata });
  expect(send).toHaveBeenCalledTimes(1);
  await TagWithdrawalService.transition(row.id, 'processing', 'manual-admin', {}, null);
  await TagWithdrawalService.transition(row.id, 'paid', 'manual-admin', { paymentCompleted: true, paymentReference: 'manual-confirmed' }, null);
  await TagWithdrawalService.transition(row.id, 'paid', 'manual-admin', { paymentCompleted: true, paymentReference: 'manual-confirmed' }, null);
  expect(await WalletWithdrawal.countDocuments()).toBe(1);
  expect(await Wallet.findById(wallet._id)).toMatchObject({ status: 'closed', balance: 0 });
  expect((await ReconciliationService.checkWalletBalances(String(event._id))).ok).toBe(true);
});

it('keeps lookup outages manual only before the first send has started', async () => {
  jest.spyOn(YeboPayClient.prototype, 'findDisbursement').mockRejectedValue(new Error('API unavailable'));
  const row = await TagWithdrawalService.request(input, 'buyer');
  expect(row.status).toBe('processing');
  expect(send).not.toHaveBeenCalled();
  expect((await TagWithdrawalRequest.findById(row.id))!.manualHandoffAt).toBeInstanceOf(Date);
});

it('does not create another request after a manual rejection with a new transaction key', async () => {
  send.mockImplementationOnce(async p => { remote = { ...response(p.withdrawalId, 'FAILED'), failure_code: 'OPERATOR_UNAVAILABLE' }; return remote; });
  const row = await TagWithdrawalService.request(input, 'buyer');
  await TagWithdrawalService.transition(row.id, 'rejected', 'manual-admin', { rejectionReason: 'Invalid payout details' }, null);
  expect(await Wallet.findById(wallet._id)).toMatchObject({ status: 'active', balance: 12345 });
  await expect(TagWithdrawalService.request({ ...input, clientTxnId: randomUUID() }, 'buyer')).rejects.toThrow('already been requested');
  expect(await TagWithdrawalRequest.countDocuments()).toBe(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([
  { amount: '120.96' }, { currency: 'ZAR' }, { payee_msisdn: '+26878123456' }, { livemode: false },
  { channel: 'SZ.OTHER' }, { metadata: { source: 'elsewhere' } },
])('rejects mismatched transfer details %j', async patch => {
  const row = { _id: 'withdrawal', eventId: event._id, payoutAmount: 12095 };
  expect(() => assertWithdrawalResult(row, { ...response('withdrawal'), ...patch }, '+26878422613')).toThrow('do not match');
});

it('keeps provider diagnostics out of the attendee response but available to staff', async () => {
  send.mockImplementation(async p => { remote = { ...response(p.withdrawalId, 'FAILED'), failure_code: 'UNKNOWN', failure_reason: 'HTTP 403' }; return remote; });
  const result = await TagWithdrawalService.request(input, 'buyer');
  expect(result.status).toBe('processing');
  expect(result).not.toHaveProperty('processingError');
  expect(result.statusMessage).toMatch(/taking a little longer/);
  const stored = await TagWithdrawalRequest.findById(result.id);
  expect(stored!.processingError).toMatch(/not confirmed/);
});
