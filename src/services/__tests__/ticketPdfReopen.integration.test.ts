import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import QRCode from 'qrcode';
import { inflateSync } from 'zlib';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { Event } from '@models/event.model';
import { Ticket } from '@models/ticket.model';
import { TicketSale } from '@models/ticketSale.model';
import { EventStatus } from '@interfaces/event.interface';
import { TicketStatus, PaymentMethod, PaymentStatus, SalesChannel } from '@interfaces/ticket.interface';
import { EventService } from '@services/event.service';
import { TicketPdfService } from '@services/ticketPdf.service';
import { TicketService } from '@services/ticket.service';
import { YeboLinkClient } from '@services/yebolink.client';

// Test double for the existing R2 public origin; the Event and Ticket records,
// update service, renderer, delivery service and HTTP requests are real.
const objects = new Map<string, { bytes: Buffer; cacheControl?: string; metadata?: Record<string, string> }>();
jest.mock('@utils/updatesR2', () => ({ updatesR2: {
  publicUrl: (key: string) => `https://cdn.carrottickets.com/${key}`,
  putBuffer: async (key: string, bytes: Buffer, _type: string, cacheControl?: string, metadata?: Record<string, string>) => { objects.set(key, { bytes, cacheControl, metadata }); },
  getMetadata: async (key: string) => objects.get(key)?.metadata || {},
  listKeys: async function* (prefix: string) { for (const key of objects.keys()) if (key.startsWith(prefix)) yield key; },
} }));

// PDFKit uses deflated content streams and hex-encoded WinAnsi text.
function pdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  const text: string[] = [];
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try {
      const stream = inflateSync(Buffer.from(match[1]!, 'latin1')).toString('latin1');
      for (const item of stream.matchAll(/<([0-9a-fA-F]+)>/g)) text.push(Buffer.from(item[1]!, 'hex').toString('latin1'));
    } catch { /* PDF image streams need not contain text. */ }
  }
  return text.join('');
}

beforeAll(connectTestDb);
afterEach(async () => { objects.clear(); jest.restoreAllMocks(); await clearTestDb(); });
afterAll(disconnectTestDb);

it('reopens the issued URL after an event edit and sends a current PDF attachment', async () => {
  const vendorId = new mongoose.Types.ObjectId();
  const buyerId = new mongoose.Types.ObjectId();
  const saleId = new mongoose.Types.ObjectId();
  const event = await Event.create({
    vendorId, name: 'Evening event', venue: 'Hall', status: EventStatus.PUBLISHED,
    eventDate: new Date('2030-01-01T00:00:00Z'), startTime: new Date('2030-01-01T18:00:00Z'),
    endTime: new Date('2030-01-01T21:00:00Z'), ticketTypes: [],
  });
  const ticket = await Ticket.create({
    eventId: event._id, vendorId, buyerId, saleId, ticketId: 'ABCDEFGH', ticketType: 'Complimentary', price: 0,
    customerName: 'Recipient', customerEmail: 'recipient@example.test', status: TicketStatus.CHECKED_IN,
    checkedInAt: new Date('2029-12-01T12:00:00Z'),
  });
  await TicketSale.create({
    _id: saleId, eventId: event._id, vendorId, ticketIds: [ticket._id], quantity: 1,
    totalAmount: 0, paymentMethod: PaymentMethod.CASH, paymentStatus: PaymentStatus.COMPLETED,
    soldBy: vendorId, soldByType: 'Vendor', channel: SalesChannel.BOX_OFFICE, soldAt: new Date(),
  });
  await ticket.populate('eventId');
  const qr = jest.spyOn(QRCode, 'toBuffer');
  const formatted = jest.spyOn(TicketPdfService as any, 'fmtEventRange');
  const issued = await TicketPdfService.ensureTicketPdf(ticket);
  const path = new URL(issued.pdfUrl!).pathname;
  const origin = express();
  origin.use((req, res) => {
    const object = objects.get(req.path.slice(1));
    if (!object) { res.sendStatus(404); return; }
    if (object.cacheControl) res.set('Cache-Control', object.cacheControl);
    res.type('application/pdf').send(object.bytes);
  });
  const original = await request(origin).get(path).expect(200);
  expect(pdfText(original.body)).toContain('01 Jan 2030');
  expect(formatted.mock.results[0]!.value).toContain('01 Jan 2030');
  const before = await Ticket.findById(ticket._id).lean();
  const saleBefore = await TicketSale.findById(saleId).lean();

  await EventService.updateEvent(String(event._id), String(vendorId), {
    startTime: new Date('2030-01-03T18:00:00Z'), endTime: new Date('2030-01-04T01:00:00Z'),
  }, true);
  const reopened = await request(origin).get(path).expect(200);
  expect(reopened.body.equals(original.body)).toBe(false);
  expect(reopened.headers['cache-control']).toBe('public, max-age=0, must-revalidate');
  expect(formatted.mock.results[1]!.value).toContain('03 Jan 2030');
  expect(formatted.mock.results[1]!.value).toContain('04 Jan 2030');
  expect(pdfText(reopened.body)).toContain('03 Jan 2030');
  expect(pdfText(reopened.body)).toContain('04 Jan 2030');
  expect(pdfText(reopened.body)).toContain('ABCDEFGH');
  expect(qr.mock.calls.map(call => call[0])).toEqual(['ABCDEFGH', 'ABCDEFGH']);
  expect(await Ticket.findById(ticket._id).lean()).toEqual(before);
  expect(await TicketSale.findById(saleId).lean()).toEqual(saleBefore);
  const render = jest.spyOn(TicketPdfService, 'buildTicketPdfBuffer');
  await EventService.updateEvent(String(event._id), String(vendorId), {
    startTime: new Date('2030-01-03T18:00:00Z'), endTime: new Date('2030-01-04T01:00:00Z'),
  }, true);
  expect(render).not.toHaveBeenCalled();

  const send = jest.spyOn(YeboLinkClient, 'sendEmail').mockResolvedValue({ messageId: 'test', status: 'queued' });
  const reloaded = await Ticket.findById(ticket._id).populate('eventId');
  expect(await TicketService.sendTicketToItsRecipient(reloaded!, 'email')).toEqual({ sent: true });
  const [recipient, , html, , attachments] = send.mock.calls[0]!;
  expect(recipient).toBe('recipient@example.test');
  expect(html).toContain('03 Jan 2030');
  expect(attachments).toHaveLength(1);
  const attachedPath = new URL(attachments![0]!.url).pathname;
  const attachment = await request(origin).get(attachedPath).expect(200);
  expect(pdfText(attachment.body)).toContain('03 Jan 2030');
  expect(formatted.mock.results[2]!.value).toContain('03 Jan 2030');
});
