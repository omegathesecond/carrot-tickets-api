import type { ITicket, ITicketSale } from '@interfaces/ticket.interface';

import { ExportService } from '@services/export.service';

function attendeePhone(registration: ITicket['registration'] | null): unknown {
  const id = registration?.form.attendeePhoneFieldId;
  return id && registration?.form.fields.some(field => field.id === id && field.type === 'phone')
    ? registration.answers[id] : undefined;
}

export function attendeeCsv(sales: readonly Partial<ITicketSale>[], tickets: readonly Partial<ITicket>[]): string {
  const rows: unknown[][] = [['Attendee name', 'Email address', 'Phone number', 'Ticket type', 'Quantity', 'Order number', 'Purchase date', 'Payment status', 'Check-in status']];
  const bySale = new Map<string, Partial<ITicket>[]>();
  for (const ticket of tickets) {
    const key = String(ticket.saleId);
    bySale.set(key, [...(bySale.get(key) || []), ticket]);
  }
  for (const sale of sales) {
    const issued = bySale.get(String(sale._id)) || [];
    const common = [sale.saleId, sale.soldAt ? new Date(sale.soldAt).toISOString() : '', sale.paymentStatus];
    if (issued.length) {
      for (const ticket of issued) {
        const registration = ticket.registration;
        const phone = attendeePhone(registration);
        rows.push([ticket.customerName, ticket.customerEmail, phone || ticket.customerPhone, ticket.ticketType, 1, ...common, ticket.checkedInAt ? 'Checked in' : 'Not checked in']);
      }
    } else {
      if (sale.registrations?.some(Boolean) && sale.lines?.length) {
        let index = 0;
        for (const line of sale.lines) for (let i = 0; i < line.quantity; i++) {
          const registration = sale.registrations[index++];
          const nameId = registration?.form.attendeeNameFieldId;
          rows.push([nameId ? registration?.answers[nameId] || sale.customerName : sale.customerName,
            sale.customerEmail, attendeePhone(registration) || sale.customerPhone,
            line.ticketTypeName, 1, ...common, 'Not issued']);
        }
      } else {
        for (const line of sale.lines || []) rows.push([sale.customerName, sale.customerEmail, sale.customerPhone, line.ticketTypeName, line.quantity, ...common, 'Not issued']);
        if (!sale.lines?.length) rows.push([sale.customerName, sale.customerEmail, sale.customerPhone, '', sale.quantity, ...common, 'Not issued']);
      }
    }
  }
  // Prefix dangerous spreadsheet inputs even when preceded by whitespace.
  const safe = rows.map(row => row.map(value => typeof value === 'string' && /^[\s\u0000-\u001f]*[=+\-@]/.test(value) ? `'${value}` : value));
  return '\uFEFF' + ExportService.arrayToCSV(safe);
}
