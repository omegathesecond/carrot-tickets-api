import { attendeeCsv } from '@services/attendeeExport.service';
import type { ITicket, ITicketSale } from '@interfaces/ticket.interface';
import { ExportService } from '@services/export.service';

const header = ['Attendee name (as recorded)', 'Order contact name', 'Ticket/order contact email',
  'Designated attendee phone', 'Order contact phone', 'Ticket contact phone', 'Ticket type', 'Quantity',
  'Order number', 'Purchase date', 'Payment status', 'Check-in status', 'Registration contact answers', 'Order registration contact answers'];
const expected = (...rows: unknown[][]) => '\uFEFF' + ExportService.arrayToCSV([header, ...rows]);
const sale = (value: object) => value as ITicketSale;
const ticket = (value: object) => value as ITicket;

it('separates attendee, order and ticket phone provenance while retaining labelled captured answers', () => {
  const form = { attendeePhoneFieldId: 'phone', fields: [
    { id: 'guardian', type: 'phone', label: 'Guardian phone' }, { id: 'phone', type: 'phone', label: 'Your phone' },
  ] };
  const sales = [sale({ _id: 's1', saleId: 'ORDER-1', soldAt: new Date('2026-01-01T00:00:00Z'), paymentStatus: 'completed', customerName: 'Buyer', customerPhone: '+26812345678' })];
  const tickets = [ticket({ saleId: 's1', customerName: 'First, Person', customerEmail: 'buyer@example.test', customerPhone: '+26822222222', ticketType: 'General', checkedInAt: new Date(), registration: { form, answers: { guardian: '+26811111111', phone: '+26899999999' } } })];
  expect(attendeeCsv(sales, tickets)).toBe(expected([
    'First, Person', 'Buyer', 'buyer@example.test', "'+26899999999", "'+26812345678", "'+26822222222",
    'General', 1, 'ORDER-1', '2026-01-01T00:00:00.000Z', 'completed', 'Checked in',
    'Guardian phone: +26811111111\nYour phone: +26899999999', '',
  ]));
});

it('includes unissued orders without inventing an attendee name or claiming check-in', () => {
  const csv = attendeeCsv([sale({ _id: 's2', saleId: 'ORDER-2', customerName: 'Buyer', quantity: 2, lines: [{ ticketTypeName: 'General', quantity: 2 }], paymentStatus: 'pending' })], []);
  expect(csv).toBe(expected([undefined, 'Buyer', undefined, undefined, undefined, undefined, 'General', 2, 'ORDER-2', '', 'pending', 'Not issued', '', '']));
});

it('protects spreadsheet formulas preceded by control characters', () => {
  expect(attendeeCsv([sale({ _id: 's', saleId: 'ORDER', customerName: '\u0001 =1+1', quantity: 1 })], [])).toContain("'\u0001 =1+1");
  expect(attendeeCsv([sale({ _id: 's', saleId: 'ORDER' })], [ticket({ saleId: 's', customerName: '=malicious()' })])).toContain("'=malicious()");
});

it('lists named registrations individually before tickets are issued', () => {
  const form = { attendeeNameFieldId: 'name', attendeePhoneFieldId: 'phone', fields: [
    { id: 'name', type: 'text', label: 'Name' }, { id: 'guardian', type: 'phone', label: 'Guardian phone' }, { id: 'phone', type: 'phone', label: 'Your phone' },
  ] };
  const csv = attendeeCsv([sale({ _id: 's3', saleId: 'ORDER-3', quantity: 2, lines: [{ ticketTypeName: 'General', quantity: 2 }], registrations: [
    { form, answers: { name: 'Alice', guardian: '999', phone: '123' } }, { form, answers: { name: 'Bob' } },
  ] })], []);
  const order = 'Registration 1: Guardian phone: 999\nRegistration 1: Your phone: 123';
  expect(csv).toBe(expected(
    ['Alice', undefined, undefined, '123', undefined, undefined, 'General', 1, 'ORDER-3', '', undefined, 'Not issued', 'Guardian phone: 999\nYour phone: 123', order],
    ['Bob', undefined, undefined, undefined, undefined, undefined, 'General', 1, 'ORDER-3', '', undefined, 'Not issued', '', order],
  ));
});

it('reports old phone answers under their labels without guessing attendee identity', () => {
  const registration = { form: { fields: [
    { id: 'guardian', type: 'phone', label: 'Emergency contact phone' },
  ] }, answers: { guardian: '999' } };
  const sales = [sale({ _id: 's', saleId: 'ORDER', customerPhone: '123', lines: [{ ticketTypeName: 'General', quantity: 1 }], registrations: [registration] })];
  const contacts = 'Emergency contact phone: 999';
  const order = 'Registration 1: Emergency contact phone: 999';
  expect(attendeeCsv(sales, [])).toBe(expected([undefined, undefined, undefined, undefined, '123', undefined, 'General', 1, 'ORDER', '', undefined, 'Not issued', contacts, order]));
  expect(attendeeCsv(sales, [ticket({ saleId: 's', customerPhone: '456', ticketType: 'General', registration })])).toBe(expected([undefined, undefined, undefined, undefined, '123', '456', 'General', 1, 'ORDER', '', undefined, 'Not checked in', contacts, order]));
});

it('preserves order registration contacts when an issued ticket has no embedded snapshot', () => {
  const registration = { form: { fields: [{ id: 'phone', type: 'phone', label: 'Phone supplied at checkout' }] }, answers: { phone: '789' } };
  const csv = attendeeCsv([sale({ _id: 's', saleId: 'ORDER', registrations: [registration] })], [ticket({ saleId: 's', ticketType: 'General' })]);
  expect(csv).toBe(expected([undefined, undefined, undefined, undefined, undefined, undefined, 'General', 1, 'ORDER', '', undefined, 'Not checked in', '', 'Registration 1: Phone supplied at checkout: 789']));
});
