import { NextFunction, Request, Response } from 'express';
import { Ticket } from '@models/ticket.model';
import { TicketSale } from '@models/ticketSale.model';
import { loadOwnedEvent } from '@middleware/tradingScope.middleware';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { HEX24 } from '@utils/controllerHelpers.util';
import { attendeeCsv } from '@services/attendeeExport.service';

export class AttendeeExportController {
  static async event(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const eventId = String(req.params.eventId);
      if (!HEX24.test(eventId)) { ApiResponseUtil.badRequest(res, 'Invalid event ID'); return; }
      if (!await loadOwnedEvent(req, res, eventId)) return;
      const [sales, tickets] = await Promise.all([
        TicketSale.find({ eventId, isAllocation: { $ne: true } }).lean(),
        Ticket.find({ eventId, saleId: { $exists: true } }).lean(),
      ]);
      res.set('Cache-Control', 'no-store').type('text/csv').attachment(`attendees-${eventId}.csv`).send(attendeeCsv(sales, tickets));
    } catch (error) { next(error); }
  }
}
