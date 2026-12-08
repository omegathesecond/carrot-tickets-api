import mongoose from 'mongoose';
import { EventFinancialsService } from '../eventFinancials.service';
import { Event } from '@models/event.model';
import { TicketSale } from '@models/ticketSale.model';

afterEach(() => jest.restoreAllMocks());
it('limits organizer financial aggregation to both the verified event and owner', async () => {
  const ownerId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const eventId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  jest.spyOn(Event, 'findOne').mockReturnValue({ select: jest.fn().mockResolvedValue({ currency: 'SZL' }) } as any);
  const aggregate = jest.spyOn(TicketSale, 'aggregate').mockResolvedValue([]);
  await EventFinancialsService.getEventFinancials(eventId, ownerId, false);
  expect(aggregate).toHaveBeenCalledWith(expect.arrayContaining([
    { $match: { eventId: new mongoose.Types.ObjectId(eventId), vendorId: new mongoose.Types.ObjectId(ownerId) } },
  ]));
});
