import { TicketPdfService } from '@services/ticketPdf.service';

function ticket(overrides: Record<string, any> = {}) {
  return {
    ticketId: 'TKT-TEST-001',
    ticketType: 'VIP',
    price: 150,
    status: 'sold',
    customerName: 'Jane Doe',
    customerPhone: '+26876543210',
    eventId: {
      name: 'Test Event',
      venue: 'Test Venue',
      eventDate: new Date('2026-12-01'),
      startTime: new Date('2026-12-01T18:00:00Z'),
      endTime: new Date('2026-12-01T22:00:00Z'),
    },
    ...overrides,
  } as any;
}

describe('TicketPdfService', () => {
  it('uses event-local start and end dates across midnight', () => {
    const format = (TicketPdfService as any).fmtEventRange;
    expect(format('2026-12-01T21:30:00Z', '2026-12-02T01:00:00Z'))
      .toBe('Tue, 01 Dec 2026 · 23:30 - Wed, 02 Dec 2026 · 03:00');
  });
  it('renders a valid PDF for a ticket with a populated event', async () => {
    const buffer = await TicketPdfService.buildTicketPdfBuffer(ticket());
    expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('rejects a ticket without event details instead of displaying an incomplete date', async () => {
    await expect(TicketPdfService.buildTicketPdfBuffer(ticket({ eventId: undefined }))).rejects.toThrow('Event start and end times are required');
  });

  it('renders a valid PDF when the ticket has no price or customer name', async () => {
    const buffer = await TicketPdfService.buildTicketPdfBuffer(
      ticket({ price: undefined, customerName: undefined }),
    );
    expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('bundles multiple tickets into one multi-page PDF', async () => {
    const buffer = await TicketPdfService.buildBundlePdfBuffer([ticket(), ticket({ ticketId: 'TKT-TEST-002' })]);
    expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('rejects an empty bundle', async () => {
    await expect(TicketPdfService.buildBundlePdfBuffer([])).rejects.toThrow('No tickets to bundle');
  });
});
