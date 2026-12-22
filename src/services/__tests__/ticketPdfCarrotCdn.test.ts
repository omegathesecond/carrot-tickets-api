/**
 * Ticket PDFs must be stored on the CARROT bucket and handed out under
 * cdn.carrottickets.com. They used to go to the legacy `keshless-tickets`
 * bucket, so the link in every ticket SMS and email read
 * "keshless-tickets-media.omevision.com" — the customer's first impression of
 * a product that is no longer called Keshless.
 */
import { TicketPdfStatus } from '@interfaces/ticket.interface';

const putBuffer = jest.fn().mockResolvedValue(undefined);
const publicUrl = jest.fn((key: string): string => `https://cdn.carrottickets.com/${key}`);
const objects = new Map<string, Buffer>();
const listKeys = jest.fn(async function* (_prefix: string): AsyncGenerator<string> { for (const key of objects.keys()) yield key; });

jest.mock('@utils/updatesR2', () => ({
  updatesR2: {
    putBuffer: (key: string, buffer: Buffer, contentType: string, cacheControl?: string) => putBuffer(key, buffer, contentType, cacheControl),
    publicUrl: (key: string) => publicUrl(key),
    listKeys: (prefix: string) => listKeys(prefix),
    getMetadata: async () => ({}),
  },
}));

// The legacy client must not be reached at all for ticket PDFs.
const legacyUploadFile = jest.fn();
jest.mock('@utils/r2.service', () => ({
  R2Service: { uploadFile: (a: string, b: string, c: Buffer, d: string) => legacyUploadFile(a, b, c, d) },
}));

import { TicketPdfService } from '@services/ticketPdf.service';
import { Ticket } from '@models/ticket.model';
import { Event } from '@models/event.model';
import { EventService } from '@services/event.service';

function ticket(overrides: Record<string, any> = {}) {
  return {
    ticketId: 'TKT-CDN-001',
    ticketType: 'VIP',
    price: 150,
    status: 'sold',
    customerName: 'Jane Doe',
    eventId: {
      _id: 'evt123',
      name: 'Test Event',
      venue: 'Test Venue',
      eventDate: new Date('2026-12-01'),
      startTime: new Date('2026-12-01T18:00:00Z'),
      endTime: new Date('2026-12-01T22:00:00Z'),
    },
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

beforeEach(() => {
  putBuffer.mockClear();
  publicUrl.mockClear();
  legacyUploadFile.mockClear();
  objects.clear();
  listKeys.mockClear();
});

it('stores the ticket PDF on the Carrot bucket and returns a cdn.carrottickets.com url', async () => {
  const t = ticket();

  const res = await TicketPdfService.ensureTicketPdf(t);

  expect(res.status).toBe(TicketPdfStatus.READY);
  expect(res.pdfUrl).toMatch(/^https:\/\/cdn\.carrottickets\.com\//);
  expect(res.pdfUrl).not.toMatch(/keshless/i);
  expect(t.pdfUrl).toBe(res.pdfUrl);

  // The bytes actually went to the Carrot bucket, as a PDF.
  expect(putBuffer).toHaveBeenCalledTimes(1);
  const [key, buffer, contentType] = putBuffer.mock.calls[0]!;
  expect(key).toMatch(/^tickets\/evt123\/TKT-CDN-001-[a-f0-9]{20}\.pdf$/);
  expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
  expect(contentType).toBe('application/pdf');
  expect(putBuffer.mock.calls[0]![3]).toBe('public, max-age=0, must-revalidate');

  // And the legacy Keshless bucket was not touched.
  expect(legacyUploadFile).not.toHaveBeenCalled();
});

it('refreshes an already issued link after an event edit without changing ticket state', async () => {
  const t = ticket({ buyerId: 'buyer-1', customerEmail: 'jane@example.com', checkedInAt: new Date('2026-11-01'), quantity: 1 });
  const range = jest.spyOn(TicketPdfService as any, 'fmtEventRange');
  putBuffer.mockImplementation(async (key: string, buffer: Buffer) => { objects.set(key, buffer); });
  const original = await TicketPdfService.ensureTicketPdf(t);
  const key = original.pdfUrl!.replace('https://cdn.carrottickets.com/', '');
  const originalBytes = objects.get(key)!;
  expect(range.mock.results[0]!.value).toContain('01 Dec 2026');
  const saved = { ticketId: t.ticketId, buyerId: t.buyerId, customerEmail: t.customerEmail, customerName: t.customerName, status: t.status, checkedInAt: t.checkedInAt, quantity: t.quantity, pdfUrl: t.pdfUrl };
  const updatedEvent = { ...t.eventId, status: 'draft', save: jest.fn().mockResolvedValue(undefined) };
  const eventLookup = jest.spyOn(Event, 'findOne').mockResolvedValue(updatedEvent as any);
  const currentEvent = jest.spyOn(Event, 'findById').mockResolvedValue(updatedEvent as any);
  const exists = jest.spyOn(Ticket, 'exists').mockResolvedValue({ _id: 'ticket-1' } as any);
  const lookup = jest.spyOn(Ticket, 'find').mockResolvedValue([t]);
  await EventService.updateEvent('evt123', 'vendor-1', {
    startTime: new Date('2026-12-03T18:00:00Z'), endTime: new Date('2026-12-03T22:00:00Z'),
  });
  expect(objects.get(key)!.equals(originalBytes)).toBe(false);
  expect(range.mock.results[1]!.value).toContain('03 Dec 2026');
  expect(t).toMatchObject(saved);
  expect(lookup).toHaveBeenCalledWith({ eventId: 'evt123', ticketId: { $in: [key.split('/').pop()!.slice(0, -4), 'TKT-CDN-001'] } });
  lookup.mockRestore();
  exists.mockRestore();
  eventLookup.mockRestore();
  currentEvent.mockRestore();
  range.mockRestore();
  putBuffer.mockReset().mockResolvedValue(undefined);
});

it('reports when the event was saved but published PDFs could not be refreshed', async () => {
  const savedEvent = { ...ticket().eventId, status: 'draft', save: jest.fn().mockResolvedValue(undefined) };
  const eventLookup = jest.spyOn(Event, 'findOne').mockResolvedValue(savedEvent as any);
  const exists = jest.spyOn(Ticket, 'exists').mockResolvedValue({ _id: 'ticket-1' } as any);
  listKeys.mockImplementationOnce(async function* () { throw new Error('R2 unavailable'); });
  await expect(EventService.updateEvent('evt123', 'vendor-1', { name: 'Updated' }))
    .rejects.toThrow('Event was saved, but ticket PDF refresh failed; retry the edit: R2 unavailable');
  expect(savedEvent.save).toHaveBeenCalled();
  eventLookup.mockRestore();
  exists.mockRestore();
});

it('refreshes again with the newer event when an edit races with PDF uploads', async () => {
  const first = { ...ticket().eventId, status: 'draft', save: jest.fn().mockResolvedValue(undefined) };
  const newer = { ...first, startTime: new Date('2026-12-05T18:00:00Z') };
  const lookup = jest.spyOn(Event, 'findOne').mockResolvedValue(first as any);
  const current = jest.spyOn(Event, 'findById').mockResolvedValueOnce(newer as any).mockResolvedValueOnce(newer as any);
  const refresh = jest.spyOn(TicketPdfService, 'refreshPublishedEventPdfs').mockResolvedValue(undefined);
  await EventService.updateEvent('evt123', 'vendor-1', { startTime: new Date('2026-12-03T18:00:00Z') });
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(refresh.mock.calls[0]![0].startTime).toEqual(new Date('2026-12-03T18:00:00Z'));
  expect(refresh.mock.calls[1]![0].startTime).toEqual(new Date('2026-12-05T18:00:00Z'));
  lookup.mockRestore(); current.mockRestore(); refresh.mockRestore();
});

it('marks the ticket FAILED and throws when the Carrot upload fails — never a stale url', async () => {
  putBuffer.mockRejectedValueOnce(new Error('R2 down'));
  const t = ticket({ ticketId: 'TKT-CDN-002' });

  await expect(TicketPdfService.ensureTicketPdf(t)).rejects.toThrow(/R2 down|Failed to generate/i);
  expect(t.pdfStatus).toBe(TicketPdfStatus.FAILED);
  expect(t.pdfUrl).toBeUndefined();
});


it('regenerates a cached PDF when the event time changes without changing the ticket identity', async () => {
  const t = ticket();
  const first = await TicketPdfService.ensureTicketPdf(t);
  expect(await TicketPdfService.ensureTicketPdf(t)).toEqual(first);
  expect(putBuffer).toHaveBeenCalledTimes(1);
  t.eventId.startTime = new Date('2026-12-02T18:00:00Z');
  const second = await TicketPdfService.ensureTicketPdf(t);
  expect(second.pdfUrl).not.toBe(first.pdfUrl);
  expect(putBuffer).toHaveBeenCalledTimes(2);
  expect(t.ticketId).toBe('TKT-CDN-001');
  expect(t.status).toBe('sold');
  expect(t.customerName).toBe('Jane Doe');
});
