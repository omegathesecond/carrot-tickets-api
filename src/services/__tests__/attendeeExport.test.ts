import { attendeeCsv } from '@services/attendeeExport.service';
import type { ITicket, ITicketSale } from '@interfaces/ticket.interface';

it('exports each ticket and only its order or registration contact information', () => {
  const sales = [{ _id: 's1', saleId: 'ORDER-1', soldAt: new Date('2026-01-01T00:00:00Z'), paymentStatus: 'completed', customerEmail: 'buyer@example.test' }] as unknown as ITicketSale[];
  const tickets = [
    { saleId: 's1', customerName: 'First, Person', customerEmail: 'buyer@example.test', customerPhone: '+26812345678', ticketType: 'General', checkedInAt: new Date(), registration: { form: { attendeePhoneFieldId: 'phone', fields: [{ id: 'guardian_phone', type: 'phone' }, { id: 'phone', type: 'phone' }] }, answers: { guardian_phone: '+26811111111', phone: '+26899999999' } } },
    { saleId: 's1', customerName: '=malicious()', ticketType: 'VIP' },
  ] as unknown as ITicket[];
  const csv = attendeeCsv(sales, tickets);
  expect(csv).toContain('"First, Person",buyer@example.test,\'+26899999999,General,1,ORDER-1,2026-01-01T00:00:00.000Z,completed,Checked in');
  expect(csv).toContain("'=malicious(),,,VIP,1,ORDER-1");
  expect(csv).toContain('Not checked in');
  expect(csv).not.toContain('26812345678');
});

it('includes an unissued order without claiming a check-in', () => {
  const csv = attendeeCsv([{ _id: 's2', saleId: 'ORDER-2', quantity: 2, lines: [{ ticketTypeName: 'General', quantity: 2 }], paymentStatus: 'pending' }] as unknown as ITicketSale[], []);
  expect(csv).toContain('General,2,ORDER-2,,pending,Not issued');
});

it('lists named registrations individually before tickets are issued', () => {
  const form = { attendeeNameFieldId: 'name', attendeePhoneFieldId: 'phone', fields: [{ id: 'guardian_phone', type: 'phone' }, { id: 'phone', type: 'phone' }] };
  const csv = attendeeCsv([{ _id: 's3', saleId: 'ORDER-3', quantity: 2, lines: [{ ticketTypeName: 'General', quantity: 2 }], registrations: [{ form, answers: { name: 'Alice', guardian_phone: '999', phone: '123' } }, { form, answers: { name: 'Bob' } }] }] as unknown as ITicketSale[], []);
  expect(csv).toContain('Alice,,123,General,1,ORDER-3');
  expect(csv).toContain('Bob,,,General,1,ORDER-3');
  expect(csv).not.toContain('999');
});

it('does not infer an attendee phone from an undesignated registration field', () => {
  const registration = { form: { fields: [{ id: 'guardian', type: 'phone' }] }, answers: { guardian: '999' } };
  const sales = [{ _id: 's', saleId: 'ORDER', customerPhone: '123', lines: [{ ticketTypeName: 'General', quantity: 1 }], registrations: [registration] }] as unknown as ITicketSale[];
  expect(attendeeCsv(sales, [])).toContain(',,123,General');
  expect(attendeeCsv(sales, [{ saleId: 's', customerPhone: '123', registration }] as unknown as ITicket[])).not.toContain('999');
});
