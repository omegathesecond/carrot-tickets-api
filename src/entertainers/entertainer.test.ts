import request from 'supertest';
import { Types } from 'mongoose';
import app from '@/app';
import { connectLedgerTestDb, disconnectTestDb } from '@/__tests__/helpers/mongo';
import { seedPublishedEvent } from '@/__tests__/helpers/fixtures';
import { Buyer } from '@models/buyer.model';
import { Notification } from '@models/notification.model';
import { BuyerAuthService } from '@services/buyerAuth.service';
import { EmailService } from '@services/email.service';
import { SmsService } from '@services/sms.service';
import { publishProfilePicture } from '@services/profilePicturePost.service';
import { Update } from '@models/update.model';
import { Booking } from './bookings';

const base = '/api/entertainers';
const phone = '+26878422613',
  email = 'stage@example.test',
  password = 'test-password';
const signup = {
  phone,
  email,
  password,
  confirmation: password,
  name: 'Lindi',
  categories: ['DJ', 'Musician'],
  country: 'Eswatini',
  city: 'Manzini',
};
let id: string, auth: string, client: string, other: string;
const otp = (identifier: string) =>
  request(app).post('/api/public/auth/request-otp').send({ identifier, accountRole: 'entertainer' });
beforeAll(async () => {
  process.env.R2_PUBLIC_URL = 'https://cdn.example.test';
  await connectLedgerTestDb();
  const sms = jest.spyOn(SmsService, 'sendOtp').mockResolvedValue(true);
  const mail = jest.spyOn(EmailService, 'sendOtp').mockResolvedValue(true);
  await otp(phone).expect(200);
  await otp(email).expect(200);
  const codes = { phoneCode: sms.mock.calls[0]![1], emailCode: mail.mock.calls[0]![1] };
  await request(app)
    .post(base + '/register')
    .send({ ...signup, ...codes, phoneCode: '12345' })
    .expect(400);
  await request(app)
    .post(base + '/register')
    .send({ ...signup, ...codes, phoneCode: codes.phoneCode === '999999' ? '999998' : '999999' })
    .expect(400);
  const response = await request(app)
    .post(base + '/register')
    .send({ ...signup, ...codes })
    .expect(200);
  expect(response.body.data.identity.accountRole).toBe('entertainer');
  auth = 'Bearer ' + response.body.data.accessToken;
  id = String((await Buyer.findOne({ email }).orFail())._id);
  const makeClient = async (name: string) =>
    'Bearer ' +
    BuyerAuthService.signToken(
      await Buyer.create({
        email: name + '@example.test',
        name,
        password,
        avatarUrl: 'https://cdn.example.test/client.jpg',
      }),
    );
  client = await makeClient('client');
  other = await makeClient('other');
}, 90000);
afterAll(async () => {
  jest.restoreAllMocks();
  await disconnectTestDb();
});
const setPhoto = async () =>
  Buyer.updateOne(
    { _id: id },
    { avatarUrl: 'https://cdn.example.test/buyers/' + id + '/avatar/1796814207471-avatar.jpg' },
  );
it('persists the professional role with ticket access and no vendor or ordinary-user management access', async () => {
  const member = await Buyer.findById(id).orFail();
  expect(member.accountRole).toBe('entertainer');
  expect(member.phoneVerifiedAt).toBeTruthy();
  expect(member.emailVerifiedAt).toBeTruthy();
  const { eventId, ticketTypeId } = await seedPublishedEvent({ price: 0 });
  jest.spyOn(SmsService, 'sendTicketConfirmation').mockResolvedValue(true);
  jest.spyOn(EmailService, 'sendTicketConfirmation').mockResolvedValue(true);
  await request(app)
    .post('/api/public/purchase/free')
    .set('Authorization', auth)
    .send({ eventId, items: [{ ticketTypeId, quantity: 1 }] })
    .expect(201);
  const tickets = await request(app).get('/api/public/my-tickets').set('Authorization', auth).expect(200);
  expect(tickets.body.data).toHaveLength(1);
  await request(app)
    .get('/api/tickets/events/' + eventId + '/registration-form')
    .set('Authorization', auth)
    .expect(403);
  await request(app)
    .get(base + '/me')
    .set('Authorization', client)
    .expect(403);
  await request(app)
    .patch(base + '/me')
    .set('Authorization', client)
    .send({ accountRole: 'entertainer' })
    .expect(403);
  await request(app)
    .post('/api/public/auth/login')
    .send({ accountRole: 'entertainer', identifier: 'client@example.test', password })
    .expect(403);
  const login = await request(app)
    .post('/api/public/auth/login')
    .send({ accountRole: 'entertainer', identifier: phone, password })
    .expect(200);
  expect(login.body.data.identity.accountRole).toBe('entertainer');
});
it('keeps incomplete profiles private and exposes only selected posts and real appearances', async () => {
  await Buyer.updateOne({ _id: id }, { avatarUrl: 'https://elsewhere.test/avatar.jpg' });
  expect((await request(app).get(base).expect(200)).body.data.items).toHaveLength(0);
  await request(app)
    .get(base + '/profile/' + id)
    .expect(404);
  await setPhoto();
  expect((await request(app).get(base + '?category=DJ').expect(200)).body.data.items.map((row: any) => row.id)).toContain(id);
  expect((await request(app).get(base + '?category=Poet').expect(200)).body.data.items.map((row: any) => row.id)).not.toContain(id);
  await request(app).get(base + '?category=invalid').expect(400);
  expect((await request(app).get(base).expect(200)).body.data.items[0].categories).toEqual([
    'DJ',
    'Musician',
  ]);
  await request(app)
    .patch(base + '/me')
    .set('Authorization', auth)
    .send({
      name: 'Lindi',
      categories: ['DJ'],
      country: 'SZ',
      city: 'Manzini',
      areas: ['Mbabane'],
      links: ['https://example.test'],
      bio: 'Music',
      experience: 'Show',
    })
    .expect(200);
  const { eventId } = await seedPublishedEvent();
  await request(app)
    .put(base + '/me/events/' + eventId)
    .set('Authorization', auth)
    .expect(200);
  await request(app)
    .put(base + '/me/cover/' + eventId)
    .set('Authorization', auth)
    .expect(404);
  const account = await Buyer.findById(id).orFail();
  await publishProfilePicture(account._id, account.avatarUrl!);
  const post = await Update.findOne({ authorId: id }).orFail();
  for (const field of ['cover', 'portfolio'])
    await request(app)
      .put(base + '/me/' + field + '/' + post.id)
      .set('Authorization', auth)
      .expect(200);
  const result = (
    await request(app)
      .get(base + '/profile/' + id)
      .expect(200)
  ).body.data;
  expect(result.portfolio).toHaveLength(1);
  const clip = await Update.create({
    authorType: 'buyer',
    authorId: id,
    kind: 'video',
    caption: 'Live clip',
    media: [
      {
        rawKey: 'private',
        status: 'ready',
        video: {
          url: 'https://cdn.example.test/demo.mp4',
          poster: 'https://cdn.example.test/demo.jpg',
          width: 720,
          height: 1280,
          durationSec: 30,
        },
      },
    ],
  });
  await request(app)
    .put(base + '/me/portfolio/' + clip.id)
    .set('Authorization', auth)
    .expect(200);
  await request(app)
    .put(base + '/me/cover/' + clip.id)
    .set('Authorization', auth)
    .expect(404);
  const withVideo = (
    await request(app)
      .get(base + '/profile/' + id)
      .expect(200)
  ).body.data;
  expect(withVideo.portfolio.some((p: any) => p.kind === 'video')).toBe(true);
  expect(JSON.stringify(withVideo)).not.toContain('rawKey');
  await request(app)
    .delete(base + '/me/portfolio/' + clip.id)
    .set('Authorization', auth)
    .expect(200);
  expect(result.coverUrl).toBe(account.avatarUrl);
  expect(result.appearances[0]._id).toBe(String(eventId));
  expect(result.email).toBeUndefined();
  expect(result.phone).toBeUndefined();
  expect(result.bookings).toBeUndefined();
});
it('lists the owner’s text and ready media posts without other authors or unfinished media', async () => {
  const ownText = await Update.collection.insertOne({ authorType: 'buyer', authorId: (await Buyer.findById(id).orFail())._id, kind: 'image', caption: 'My text post', media: [], status: 'active', createdAt: new Date(), updatedAt: new Date() });
  const otherBuyer = await Buyer.findOne({ email: 'other@example.test' }).orFail();
  await Update.collection.insertOne({ authorType: 'buyer', authorId: otherBuyer._id, kind: 'image', caption: 'Someone else', media: [], status: 'active', createdAt: new Date(), updatedAt: new Date() });
  await Update.collection.insertOne({ authorType: 'buyer', authorId: (await Buyer.findById(id).orFail())._id, kind: 'image', caption: 'Uploading', media: [{ status: 'pending', rawKey: 'private' }], status: 'active', createdAt: new Date(), updatedAt: new Date() });
  const result = await request(app).get(base + '/me/library').set('Authorization', auth).expect(200);
  expect(result.body.data.items.some((post: any) => post.id === String(ownText.insertedId) && post.caption === 'My text post' && post.media.length === 0)).toBe(true);
  expect(result.body.data.items.some((post: any) => post.caption === 'Someone else' || post.caption === 'Uploading')).toBe(false);
  expect(result.body.data.items.some((post: any) => post.kind === 'video' && post.media.length > 0)).toBe(true);
});
it('orders and paginates a populated owner library by creation time with stable ties', async () => {
  const authorId = (await Buyer.findById(id).orFail())._id;
  const timestamp = new Date('2030-01-01T00:00:00.000Z');
  const older = Array.from({ length: 30 }, (_, i) => ({
    _id: new Types.ObjectId((1000 + i).toString(16).padStart(24, '0')),
    authorType: 'buyer', authorId, kind: 'image', caption: `Older ${i}`,
    media: [], status: 'active', createdAt: timestamp, updatedAt: timestamp,
  }));
  const newestId = new Types.ObjectId('000000000000000000000001');
  await Update.collection.insertMany([...older, {
    _id: newestId, authorType: 'buyer', authorId, kind: 'image', caption: 'New profile picture',
    media: [], status: 'active', createdAt: new Date('2031-01-01T00:00:00.000Z'), updatedAt: timestamp,
  }]);
  const first = (await request(app).get(base + '/me/library').set('Authorization', auth).expect(200)).body.data;
  expect(first.items[0].id).toBe(String(newestId));
  expect(first.items).toHaveLength(24);
  expect(first.next).toBeTruthy();
  const second = (await request(app).get(base + '/me/library').query({ before: first.next }).set('Authorization', auth).expect(200)).body.data;
  const allIds = [...first.items, ...second.items].map((post: any) => post.id);
  expect(new Set(allIds).size).toBe(allIds.length);
  expect(older.every((post) => allIds.includes(String(post._id)))).toBe(true);
  await request(app).get(base + '/me/library').query({ before: 'invalid' }).set('Authorization', auth).expect(400);
});
it('enforces availability, booking ownership, single acceptance and completed booking reviews', async () => {
  await setPhoto();
  const book = (token: string, date: string) =>
    request(app)
      .post(base + '/profile/' + id + '/requests')
      .set('Authorization', token)
      .send({ date, bookingName: 'Our party', message: 'Play at our party' });
  await request(app)
    .patch(base + '/me/availability')
    .set('Authorization', auth)
    .send({ accepting: true, closedDates: ['2099-01-02'] })
    .expect(200);
  await book(client, '2099-01-02').expect(409);
  await book(auth, '2099-01-03').expect(400);
  await book(client, '2099-01-03').expect(200);
  await book(other, '2099-01-03').expect(200);
  const sent = (await request(app).get(base + '/requests').set('Authorization', client).expect(200)).body.data;
  expect(sent.sent).toHaveLength(1);
  expect(sent.sent[0].bookingName).toBe('Our party');
  expect(sent.received).toHaveLength(0);
  const inbox = (await request(app).get(base + '/requests').set('Authorization', auth).expect(200)).body.data;
  expect(inbox.received).toHaveLength(2);
  expect(inbox.sent).toHaveLength(0);
  await request(app).get(base + '/requests').expect(401);
  const [one, two] = await Booking.find().sort({ _id: 1 });
  expect(await Notification.countDocuments({ recipientId: id, type: 'entertainer_booking' })).toBe(2);
  const respond = (token: string, key: string) =>
    request(app)
      .patch(base + '/requests/' + key)
      .set('Authorization', token)
      .send({ status: 'accepted', response: 'See you there' });
  await respond(client, one!.id).expect(403);
  await respond(auth, one!.id).expect(200);
  const received = await request(app).get('/api/social/notifications').set('Authorization', auth).expect(200);
  expect(
    received.body.data.items.some(
      (n: any) => n.type === 'entertainer_booking' && n.data.direction === 'received',
    ),
  ).toBe(true);
  await respond(auth, two!.id).expect(409);
  const review = (token: string) =>
    request(app)
      .post(base + '/requests/' + one!.id + '/review')
      .set('Authorization', token)
      .send({ rating: 5, review: 'Excellent' });
  await review(client).expect(403);
  await Booking.updateOne({ _id: one!.id }, { date: '2020-01-01' });
  await review(other).expect(403);
  await review(client).expect(200);
  await review(client).expect(403);
  await request(app)
    .patch(base + '/requests/' + one!.id + '/reply')
    .set('Authorization', auth)
    .send({ reply: 'Thank you' })
    .expect(200);
  expect(
    (
      await request(app)
        .get(base + '/me')
        .set('Authorization', auth)
        .expect(200)
    ).body.data.reviews[0].reply,
  ).toBe('Thank you');
});
