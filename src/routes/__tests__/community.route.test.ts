import { seedBuyerFollows } from '../../__tests__/helpers/onboarding';
import request from 'supertest';
import app from '@/app';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { seedPublishedEvent } from '../../__tests__/helpers/fixtures';
import { signBuyerSessionToken } from '../../__tests__/helpers/auth';
import { Buyer } from '@models/buyer.model';
import { Ticket } from '@models/ticket.model';
import { TicketStatus } from '@interfaces/ticket.interface';
import { CommunityService } from '@services/community.service';

const PHONE = '+26878422613';

async function seedCommunityEvent() {
  const seeded = await seedPublishedEvent();
  await CommunityService.ensureForEvent(seeded.eventId, seeded.vendorId);
  return seeded;
}

async function seedBuyer(phone = PHONE) {
  const buyer = await Buyer.create({ phone, password: 'secret1', avatarUrl: 'https://cdn.carrottickets.com/test/avatar.jpg', name: 'Test Buyer' });
  await seedBuyerFollows('buyer', buyer.id);
  return buyer;
}

describe('community routes', () => {
  beforeAll(connectTestDb);
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('lets a user with no follows read event community while other browsing stays gated', async () => {
    const { eventId } = await seedCommunityEvent();
    await Buyer.create({ phone: PHONE, password: 'secret1', avatarUrl: 'https://cdn.carrottickets.com/test/avatar.jpg', name: 'Test Buyer' });
    const auth = `Bearer ${await signBuyerSessionToken(PHONE)}`;
    const view = await request(app).get(`/api/community/${eventId}`).set('Authorization', auth).expect(200);
    await request(app).get(`/api/community/${eventId}/members`).set('Authorization', auth).expect(200);
    await request(app).get(`/api/community/${eventId}/questions`).set('Authorization', auth).expect(200);
    await request(app).post(`/api/community/${eventId}/join`).set('Authorization', auth).expect(200);
    const channel = view.body.data.channels.find((c: any) => c.slug === 'general');
    await request(app).get(`/api/community/channels/${channel.id}/messages`).set('Authorization', auth).expect(200);
    await request(app).get(`/api/community/channels/${channel.id}/pins`).set('Authorization', auth).expect(200);
    const blocked = await request(app).get('/api/public/feed').set('Authorization', auth).expect(403);
    expect(blocked.body.error).toBe('FOLLOWING_REQUIRED');
  });

  it('serves an anonymous viewer the public who’s-going view (no membership)', async () => {
    const { eventId } = await seedCommunityEvent();
    const res = await request(app).get(`/api/community/${eventId}`).expect(200);
    // Public social proof: channels + memberCount, but no personal state.
    expect(res.body.data.eventId).toBe(eventId);
    expect(res.body.data.membership).toBeNull();
    expect(typeof res.body.data.memberCount).toBe('number');
    // The roster is public too — a signed-out visitor can see who's going.
    await request(app).get(`/api/community/${eventId}/members`).expect(200);
  });

  it('join creates a membership, assigns a username, and lists channels with locked flags', async () => {
    const { eventId } = await seedCommunityEvent();
    await seedBuyer();

    const res = await request(app)
      .post(`/api/community/${eventId}/join`)
      .set('Authorization', `Bearer ${await signBuyerSessionToken(PHONE)}`)
      .expect(200);

    const view = res.body.data;
    expect(view.eventId).toBe(eventId);
    expect(view.membership.role).toBe('member');
    expect(view.membership.ticketVerified).toBe(false);

    const slugs = view.channels.map((c: any) => c.slug).sort();
    expect(slugs).toEqual(['announcements', 'attendees', 'general']);
    const attendees = view.channels.find((c: any) => c.slug === 'attendees');
    expect(attendees.locked).toBe(true); // no ticket yet

    const buyer = await Buyer.findOne({ phone: PHONE });
    expect(buyer!.username).toBeTruthy(); // lazy backfill ran
  });

  it('join unlocks gated channels for a ticket holder', async () => {
    const { eventId, vendorId } = await seedCommunityEvent();
    await seedBuyer();
    await Ticket.create({
      eventId, vendorId, ticketType: 'General', price: 100,
      customerPhone: PHONE, status: TicketStatus.SOLD,
    });

    const res = await request(app)
      .post(`/api/community/${eventId}/join`)
      .set('Authorization', `Bearer ${await signBuyerSessionToken(PHONE)}`)
      .expect(200);

    expect(res.body.data.membership.ticketVerified).toBe(true);
    const attendees = res.body.data.channels.find((c: any) => c.slug === 'attendees');
    expect(attendees.locked).toBe(false);
  });

  it('verify-ticket upgrades a member after a later purchase', async () => {
    const { eventId, vendorId } = await seedCommunityEvent();
    await seedBuyer();
    const auth = `Bearer ${await signBuyerSessionToken(PHONE)}`;

    await request(app).post(`/api/community/${eventId}/join`).set('Authorization', auth).expect(200);

    await Ticket.create({
      eventId, vendorId, ticketType: 'General', price: 100,
      customerPhone: PHONE, status: TicketStatus.SOLD,
    });

    const res = await request(app)
      .post(`/api/community/${eventId}/verify-ticket`)
      .set('Authorization', auth)
      .expect(200);

    expect(res.body.data.membership.ticketVerified).toBe(true);
  });

  it('404s for an event without a community', async () => {
    await seedBuyer();
    const { eventId } = await seedPublishedEvent(); // NO ensureForEvent
    await request(app)
      .get(`/api/community/${eventId}`)
      .set('Authorization', `Bearer ${await signBuyerSessionToken(PHONE)}`)
      .expect(404);
  });
});
