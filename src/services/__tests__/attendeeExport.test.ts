import { attendeeCsv } from '@services/attendeeExport.service';
import type { ITicket, ITicketSale } from '@interfaces/ticket.interface';
import { ExportService } from '@services/export.service';

const header = ['Attendee name (registration)', 'Recorded ticket contact name', 'Order contact name', 'Order contact email', 'Ticket contact email',
  'Designated attendee phone', 'Order contact phone', 'Ticket contact phone', 'Ticket type', 'Quantity',
  'Order number', 'Purchase date', 'Payment status', 'Check-in status', 'Registration contact answers', 'Order registration contact answers'];
const expected = (...rows: Record<string, unknown>[]) => '\uFEFF' + ExportService.arrayToCSV([header, ...rows.map(row => header.map(column => row[column]))]);
const sale = (value: object) => value as ITicketSale;
const ticket = (value: object) => value as ITicket;

it('separates registered attendee, order and ticket contacts while retaining labelled captured answers', () => {
  const form = { attendeePhoneFieldId: 'phone', fields: [
    { id: 'guardian', type: 'phone', label: 'Guardian phone' }, { id: 'phone', type: 'phone', label: 'Your phone' },
  ] };
  const sales = [sale({ _id: 's1', saleId: 'ORDER-1', soldAt: new Date('2026-01-01T00:00:00Z'), paymentStatus: 'completed', customerName: 'Buyer', customerEmail: 'order@example.test', customerPhone: '+26812345678' })];
  const tickets = [ticket({ saleId: 's1', customerName: 'First, Person', customerEmail: 'buyer@example.test', customerPhone: '+26822222222', ticketType: 'General', checkedInAt: new Date(), registration: { form, answers: { guardian: '+26811111111', phone: '+26899999999' } } })];
  expect(attendeeCsv(sales, tickets)).toBe(expected({
    'Recorded ticket contact name': 'First, Person', 'Order contact name': 'Buyer', 'Order contact email': 'order@example.test', 'Ticket contact email': 'buyer@example.test',
    'Designated attendee phone': "'+26899999999", 'Order contact phone': "'+26812345678", 'Ticket contact phone': "'+26822222222",
    'Ticket type': 'General', Quantity: 1, 'Order number': 'ORDER-1', 'Purchase date': '2026-01-01T00:00:00.000Z',
    'Payment status': 'completed', 'Check-in status': 'Checked in', 'Registration contact answers': 'Guardian phone: +26811111111\nYour phone: +26899999999',
    'Order registration contact answers': '',
  }));
});

it('does not label the buyer copied onto issued group tickets as the registered attendee', () => {
  const csv = attendeeCsv([sale({ _id: 's', saleId: 'ORDER', customerName: 'Group buyer', customerEmail: 'order@example.test' })], [ticket({ saleId: 's', customerName: 'Group buyer', ticketType: 'General' })]);
  expect(csv).toBe(expected({ 'Recorded ticket contact name': 'Group buyer', 'Order contact name': 'Group buyer', 'Order contact email': 'order@example.test', 'Ticket type': 'General', Quantity: 1,
    'Order number': 'ORDER', 'Purchase date': '', 'Check-in status': 'Not checked in', 'Registration contact answers': '', 'Order registration contact answers': '' }));
});

it('includes unissued orders without inventing an attendee name or claiming check-in', () => {
  const csv = attendeeCsv([sale({ _id: 's2', saleId: 'ORDER-2', customerName: 'Buyer', quantity: 2, lines: [{ ticketTypeName: 'General', quantity: 2 }], paymentStatus: 'pending' })], []);
  expect(csv).toBe(expected({ 'Order contact name': 'Buyer', 'Ticket type': 'General', Quantity: 2, 'Order number': 'ORDER-2', 'Purchase date': '', 'Payment status': 'pending',
    'Check-in status': 'Not issued', 'Registration contact answers': '', 'Order registration contact answers': '' }));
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
  const common = { 'Ticket type': 'General', Quantity: 1, 'Order number': 'ORDER-3', 'Purchase date': '', 'Check-in status': 'Not issued',
    'Order registration contact answers': 'Registration 1: Guardian phone: 999\nRegistration 1: Your phone: 123' };
  expect(csv).toBe(expected(
    { ...common, 'Attendee name (registration)': 'Alice', 'Designated attendee phone': '123', 'Registration contact answers': 'Guardian phone: 999\nYour phone: 123' },
    { ...common, 'Attendee name (registration)': 'Bob', 'Registration contact answers': '' },
  ));
});

it('reports old phone answers under their labels without guessing attendee identity', () => {
  const registration = { form: { fields: [{ id: 'guardian', type: 'phone', label: 'Emergency contact phone' }] }, answers: { guardian: '999' } };
  const sales = [sale({ _id: 's', saleId: 'ORDER', customerPhone: '123', lines: [{ ticketTypeName: 'General', quantity: 1 }], registrations: [registration] })];
  const common = { 'Order contact phone': '123', 'Ticket type': 'General', Quantity: 1, 'Order number': 'ORDER', 'Purchase date': '',
    'Registration contact answers': 'Emergency contact phone: 999', 'Order registration contact answers': 'Registration 1: Emergency contact phone: 999' };
  expect(attendeeCsv(sales, [])).toBe(expected({ ...common, 'Check-in status': 'Not issued' }));
  expect(attendeeCsv(sales, [ticket({ saleId: 's', customerPhone: '456', ticketType: 'General', registration })])).toBe(expected({ ...common, 'Ticket contact phone': '456', 'Check-in status': 'Not checked in' }));
});

it('preserves order registration contacts when an issued ticket has no embedded snapshot', () => {
  const registration = { form: { fields: [{ id: 'phone', type: 'phone', label: 'Phone supplied at checkout' }] }, answers: { phone: '789' } };
  const csv = attendeeCsv([sale({ _id: 's', saleId: 'ORDER', registrations: [registration] })], [ticket({ saleId: 's', ticketType: 'General' })]);
  expect(csv).toBe(expected({ 'Ticket type': 'General', Quantity: 1, 'Order number': 'ORDER', 'Purchase date': '', 'Check-in status': 'Not checked in',
    'Registration contact answers': '', 'Order registration contact answers': 'Registration 1: Phone supplied at checkout: 789' }));
});


it('preserves collected email answers with original labels for issued and unissued registrations', () => {
  const registration = { form: { fields: [
    { id: 'guardian', type: 'text', label: 'Guardian contact' },
    { id: 'other', type: 'textarea', label: 'Other contact email' },
    { id: 'note', type: 'text', label: 'Meal preference' },
  ] }, answers: { guardian: ' guardian@example.test ', other: 'other@example.test', note: 'Vegetarian' } };
  const sales = [sale({ _id: 's', saleId: 'ORDER', lines: [{ ticketTypeName: 'General', quantity: 1 }], registrations: [registration] })];
  const contacts = 'Guardian contact:  guardian@example.test \nOther contact email: other@example.test';
  const common = { 'Ticket type': 'General', Quantity: 1, 'Order number': 'ORDER', 'Purchase date': '',
    'Registration contact answers': contacts,
    'Order registration contact answers': 'Registration 1: Guardian contact:  guardian@example.test \nRegistration 1: Other contact email: other@example.test' };
  expect(attendeeCsv(sales, [])).toBe(expected({ ...common, 'Check-in status': 'Not issued' }));
  expect(attendeeCsv(sales, [ticket({ saleId: 's', ticketType: 'General', registration })])).toBe(expected({ ...common, 'Check-in status': 'Not checked in' }));
  expect(attendeeCsv(sales, [ticket({ saleId: 's', ticketType: 'General' })])).toBe(expected({
    'Ticket type': 'General', Quantity: 1, 'Order number': 'ORDER', 'Purchase date': '',
    'Check-in status': 'Not checked in', 'Registration contact answers': '',
    'Order registration contact answers': common['Order registration contact answers'],
  }));
});
