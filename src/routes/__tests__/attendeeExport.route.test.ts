import request from 'supertest';
import mongoose from 'mongoose';
import app from '@/app';
import { seedVendorSessionToken, signAdminSessionToken } from '@/__tests__/helpers/auth';
import { connectTestDb, clearTestDb, disconnectTestDb } from '@/__tests__/helpers/mongo';
import { Event } from '@models/event.model';
import { EventStatus } from '@interfaces/event.interface';
import { TicketSale } from '@models/ticketSale.model';
import { Ticket } from '@models/ticket.model';

const owner = '64c000000000000000000a01';
const other = '64c000000000000000000b02';
beforeAll(connectTestDb);
afterEach(clearTestDb);
afterAll(disconnectTestDb);

it('requires the dedicated grant and enforces event ownership, while allowing admins', async () => {
  const date = new Date(Date.now() + 86400000);
  const event = await Event.create({ vendorId: new mongoose.Types.ObjectId(owner), name: 'Fest', venue: 'V', eventDate: date, startTime: date, endTime: date, status: EventStatus.PUBLISHED, ticketTypes: [] });
  const url = `/api/tickets/events/${event._id}/attendees.csv`;
  const token = async (id: string, permissions: string[]) => `Bearer ${await seedVendorSessionToken(id, { permissions })}`;
  expect((await request(app).get(url).set('Authorization', await token(owner, ['tickets:view_sales']))).status).toBe(403);
  expect((await request(app).get(url).set('Authorization', await token(other, ['tickets:export_attendees']))).status).toBe(403);
  const allowed = await request(app).get(url).set('Authorization', await token(owner, ['tickets:export_attendees']));
  expect(allowed.status).toBe(200);
  expect(allowed.headers['cache-control']).toBe('no-store');
  expect(allowed.text).toContain('Attendee name');
  expect((await request(app).get(url).set('Authorization', `Bearer ${await signAdminSessionToken()}`)).status).toBe(200);
});

it('exports issued tickets sold from a reseller allocation tier', async () => {
  const date = new Date(Date.now() + 86400000);
  const event = await Event.create({ vendorId: new mongoose.Types.ObjectId(owner), name: 'Fest', venue: 'V', eventDate: date, startTime: date, endTime: date, status: EventStatus.PUBLISHED, ticketTypes: [] });
  const sale = await TicketSale.create({ eventId: event._id, vendorId: owner, quantity: 1, soldBy: owner, soldByType: 'Vendor', paymentMethod: 'cash', paymentStatus: 'completed', totalAmount: 100, isAllocation: true });
  await Ticket.create({ eventId: event._id, vendorId: owner, saleId: sale._id, ticketType: 'Reseller', price: 100, customerName: 'Allocation Attendee', customerEmail: 'attendee@example.test' });
  const response = await request(app).get(`/api/tickets/events/${event._id}/attendees.csv`).set('Authorization', `Bearer ${await signAdminSessionToken()}`);
  expect(response.status).toBe(200);
  expect(response.text).toContain('Designated attendee phone,Order contact phone,Ticket contact phone');
  expect(response.text).toContain('Attendee name (registration),Recorded ticket contact name,Order contact name');
  expect(response.text).toContain(',Allocation Attendee,,,attendee@example.test,,,,Reseller,1,');
});


it('downloads only issued tickets and omits unissued payment attempts', async () => {
  const date = new Date(Date.now() + 86400000);
  const event = await Event.create({ vendorId: new mongoose.Types.ObjectId(owner), name: 'Race', venue: 'V', eventDate: date, startTime: date, endTime: date, status: EventStatus.PUBLISHED, ticketTypes: [] });
  const base = { eventId: event._id, vendorId: owner, quantity: 1, soldBy: owner, soldByType: 'Vendor', paymentMethod: 'cash', totalAmount: 100 };
  const issued = await TicketSale.create({ ...base, paymentStatus: 'completed' });
  await Ticket.create({ eventId: event._id, vendorId: owner, saleId: issued._id, ticketType: 'Race', price: 100, customerName: 'Issued runner' });
  const unissued = await TicketSale.create({ ...base, paymentStatus: 'failed', customerName: 'Failed attempt', registrations: [{ form: { fields: [{ id: 'private', type: 'text', label: 'Unissued-only field' }] }, answers: { private: 'Unissued answer' } }] });
  const response = await request(app).get(`/api/tickets/events/${event._id}/attendees.csv`).set('Authorization', `Bearer ${await signAdminSessionToken()}`);
  expect(response.status).toBe(200);
  expect(response.text.split('\n')).toHaveLength(2);
  expect(response.text).toContain('Issued runner');
  expect(response.text).toContain(issued.saleId);
  expect(response.text).not.toContain(unissued.saleId);
  expect(response.text).not.toContain('Failed attempt');
  expect(response.text).not.toContain('Unissued-only field');
  expect(response.text).not.toContain('Not issued');
});
