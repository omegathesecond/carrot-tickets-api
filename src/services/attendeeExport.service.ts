import Joi from 'joi';
import { registrationColumns } from '@services/registrationExport';
import type { ITicket, ITicketSale } from '@interfaces/ticket.interface';
import { ExportService } from '@services/export.service';

type Registration = ITicket['registration'] | null;

function attendeePhone(registration: Registration): unknown {
  const id = registration?.form.attendeePhoneFieldId;
  return id && registration?.form.fields.some(field => field.id === id && field.type === 'phone')
    ? registration.answers[id] : undefined;
}

function attendeeName(registration: Registration): unknown {
  const id = registration?.form.attendeeNameFieldId;
  return id ? registration?.answers[id] : undefined;
}

/** Report captured answers under their original labels. No historical answer
 * is guessed to be an attendee's own phone/email or mapped to another ticket. */
const capturedEmail = Joi.string().email({ tlds: { allow: false } });

function contactAnswers(registration: Registration): string {
  if (!registration) return '';
  return registration.form.fields
    .filter(field => {
      const answer = registration.answers[field.id];
      if (answer === undefined || answer === null || answer === '') return false;
      return field.type === 'phone' || (['text', 'textarea'].includes(field.type) &&
        typeof answer === 'string' && !capturedEmail.validate(answer.trim()).error);
    })
    .map(field => `${field.label}: ${String(registration.answers[field.id])}`).join('\n');
}

export function attendeeCsv(sales: readonly Partial<ITicketSale>[], tickets: readonly Partial<ITicket>[]): string {
  const columns = registrationColumns([
    ...tickets.map(ticket => ticket.registration),
    ...sales.flatMap(sale => sale.registrations ?? []),
  ]);
  const rows: unknown[][] = [[
    'Attendee name (registration)', 'Recorded ticket contact name', 'Order contact name', 'Order contact email', 'Ticket contact email',
    'Designated attendee phone', 'Order contact phone', 'Ticket contact phone',
    'Ticket type', 'Quantity', 'Order number', 'Purchase date', 'Payment status', 'Check-in status',
    'Registration contact answers', 'Order registration contact answers', ...columns.headers,
  ]];
  const bySale = new Map<string, Partial<ITicket>[]>();
  for (const ticket of tickets) {
    const key = String(ticket.saleId);
    const group = bySale.get(key);
    if (group) group.push(ticket); else bySale.set(key, [ticket]);
  }
  for (const sale of sales) {
    const issued = bySale.get(String(sale._id)) || [];
    const orderAnswers = (sale.registrations || []).flatMap((registration, index) => {
      const answers = contactAnswers(registration);
      return answers ? answers.split('\n').map(answer => `Registration ${index + 1}: ${answer}`) : [];
    }).join('\n');
    const append = (registration: Registration, ticket: Partial<ITicket> | null, ticketType: unknown, quantity: unknown, checkIn: string) => {
      rows.push([
        attendeeName(registration), ticket?.customerName, sale.customerName,
        sale.customerEmail, ticket?.customerEmail,
        attendeePhone(registration), sale.customerPhone, ticket?.customerPhone,
        ticketType, quantity, sale.saleId, sale.soldAt ? new Date(sale.soldAt).toISOString() : '',
        sale.paymentStatus, checkIn, contactAnswers(registration), orderAnswers, ...columns.values(registration),
      ]);
    };
    if (issued.length) {
      for (const ticket of issued) append(ticket.registration, ticket, ticket.ticketType, 1, ticket.checkedInAt ? 'Checked in' : 'Not checked in');
    } else if (sale.registrations?.some(Boolean) && sale.lines?.length) {
      let index = 0;
      for (const line of sale.lines) for (let i = 0; i < line.quantity; i++) {
        append(sale.registrations[index++], null, line.ticketTypeName, 1, 'Not issued');
      }
    } else if (sale.lines?.length) {
      for (const line of sale.lines) append(undefined, null, line.ticketTypeName, line.quantity, 'Not issued');
    } else {
      append(undefined, null, '', sale.quantity, 'Not issued');
    }
  }
  // Spreadsheet formula prefixes may follow ASCII controls or whitespace.
  const safe = rows.map(row => row.map(value => {
    if (typeof value !== 'string') return value;
    const prefix = Array.from(value).find(char => char.charCodeAt(0) > 31 && !/\s/.test(char));
    return prefix && '=+-@'.includes(prefix) ? `'${value}` : value;
  }));
  return '\uFEFF' + ExportService.arrayToCSV(safe);
}
