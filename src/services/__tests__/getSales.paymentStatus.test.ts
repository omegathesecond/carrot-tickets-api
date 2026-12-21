import mongoose from 'mongoose';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { TicketSale } from '@models/ticketSale.model';
import { Event } from '@models/event.model';
import { TicketService } from '@services/ticket.service';
import { PaymentMethod, PaymentStatus, SalesChannel } from '@interfaces/ticket.interface';

beforeAll(connectTestDb);
afterEach(clearTestDb);
afterAll(disconnectTestDb);

async function sale(vendorId: mongoose.Types.ObjectId, paymentStatus: PaymentStatus, channel = SalesChannel.ONLINE, eventId = new mongoose.Types.ObjectId()) {
  await TicketSale.create({
    eventId,
    vendorId,
    ticketIds: [new mongoose.Types.ObjectId()],
    quantity: 1,
    totalAmount: 50,
    paymentMethod: PaymentMethod.MTN_MOMO,
    paymentStatus,
    soldBy: new mongoose.Types.ObjectId(),
    soldByType: 'Vendor',
    channel,
    soldAt: new Date(),
  });
}

describe('getSales paymentStatus visibility', () => {
  it('organizers only see completed sales', async () => {
    const vendorId = new mongoose.Types.ObjectId();
    await sale(vendorId, PaymentStatus.COMPLETED);
    await sale(vendorId, PaymentStatus.FAILED);
    await sale(vendorId, PaymentStatus.PENDING);

    const res = await TicketService.getSales({ vendorId: vendorId.toString() });
    expect(res.data).toHaveLength(1);
    expect(res.data[0]!.paymentStatus).toBe('completed');
  });

  it('organizers cannot opt back in to failed sales via the paymentStatus filter', async () => {
    const vendorId = new mongoose.Types.ObjectId();
    await sale(vendorId, PaymentStatus.COMPLETED);
    await sale(vendorId, PaymentStatus.FAILED);

    const res = await TicketService.getSales({
      vendorId: vendorId.toString(),
      paymentStatus: PaymentStatus.FAILED,
    });
    expect(res.data).toHaveLength(1);
    expect(res.data[0]!.paymentStatus).toBe('completed');
  });

  it('super-admins see every payment status and can filter to failed', async () => {
    const vendorId = new mongoose.Types.ObjectId();
    await sale(vendorId, PaymentStatus.COMPLETED);
    await sale(vendorId, PaymentStatus.FAILED);
    await sale(vendorId, PaymentStatus.PENDING);

    const all = await TicketService.getSales({ vendorId: '', isSuperAdmin: true });
    expect(all.data).toHaveLength(3);

    const failed = await TicketService.getSales({
      vendorId: '',
      isSuperAdmin: true,
      paymentStatus: PaymentStatus.FAILED,
    });
    expect(failed.data).toHaveLength(1);
    expect(failed.data[0]!.paymentStatus).toBe('failed');
  });
});

it('returns current event times for generated history after an event edit', async () => {
  const vendorId = new mongoose.Types.ObjectId();
  const eventId = new mongoose.Types.ObjectId();
  const startTime = new Date('2026-08-15T21:30:00Z');
  const endTime = new Date('2026-08-16T01:00:00Z');
  await Event.collection.insertOne({ _id: eventId, name: 'Concert', startTime, endTime });
  await sale(vendorId, PaymentStatus.COMPLETED, SalesChannel.BOX_OFFICE, eventId);
  const updatedStart = new Date('2026-08-16T21:30:00Z');
  await Event.collection.updateOne({ _id: eventId }, { $set: { startTime: updatedStart } });
  const result = await TicketService.getSales({ vendorId: vendorId.toString(), generatedHistory: true });
  expect((result.data[0] as any).event).toMatchObject({ startTime: updatedStart, endTime });
});

it('generated history includes refunded box-office transactions while respecting vendor ownership', async () => {
  const vendorId = new mongoose.Types.ObjectId();
  await sale(vendorId, PaymentStatus.COMPLETED, SalesChannel.BOX_OFFICE);
  await sale(vendorId, PaymentStatus.REFUNDED, SalesChannel.BOX_OFFICE);
  await sale(vendorId, PaymentStatus.FAILED, SalesChannel.BOX_OFFICE);
  await sale(vendorId, PaymentStatus.COMPLETED, SalesChannel.ONLINE);
  await sale(new mongoose.Types.ObjectId(), PaymentStatus.COMPLETED, SalesChannel.BOX_OFFICE);
  const result = await TicketService.getSales({ vendorId: vendorId.toString(), generatedHistory: true });
  expect(result.data.map(s => s.paymentStatus).sort()).toEqual(['completed', 'refunded']);
});
