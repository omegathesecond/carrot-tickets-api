import { seedVendorSessionToken } from '@/__tests__/helpers/auth';
import { seedPublishedEvent } from '@/__tests__/helpers/fixtures';
import request from 'supertest';
import { randomBytes } from 'crypto';
import sharp from 'sharp';
import app from '@/app';
import { connectLedgerTestDb, disconnectTestDb } from '@/__tests__/helpers/mongo';
import { Buyer } from '@models/buyer.model';
import { BuyerAuthService } from '@services/buyerAuth.service';
import { EmailService } from '@services/email.service';
import { SmsService } from '@services/sms.service';
import { Notification } from '@models/notification.model';
import { Staff, Vault, Log, Application } from './models';
const base = '/api/permits',
  mine = base + '/mine',
  cases = base + '/staff/cases';
const get = (url: string, t: string) => request(app).get(url).set('Authorization', t);
const post = (url: string, t: string, b: object) => request(app).post(url).set('Authorization', t).send(b);
const data = {
  legal: 'Demo Legal Name',
  category: 'DJ',
  event: 'Sample festival',
  arrival: '2099-03-10',
  departure: '2099-03-13',
  consent: true,
};
let token: string,
  other: string,
  standard: string,
  reviewer: string,
  officer: string,
  second: string,
  pic: Buffer;
async function artist(n: number, entertainer = true) {
  const row = await Buyer.create({
    name: 'Artist ' + n,
    password: 'testpassword',
    email: 'artist' + n + '@example.test',
    phone: '+2687800000' + n,
    emailVerifiedAt: new Date(),
    phoneVerifiedAt: new Date(),
    ...(entertainer && {
      accountRole: 'entertainer',
      performer: { categories: ['DJ'], country: 'South Africa' },
    }),
  });
  return 'Bearer ' + BuyerAuthService.signToken(row);
}
async function staff(n: number) {
  const email = 'office' + n + '@example.test';
  const person = await Buyer.create({
    email,
    phone: '+2687900000' + n,
    emailVerifiedAt: new Date(),
    phoneVerifiedAt: new Date(),
    name: 'Officer ' + n,
    password: 'testpassword',
  });
  const jwt = 'Bearer ' + BuyerAuthService.signToken(person);
  const role = n === 1 ? 'verifier' : 'officer';
  await Staff.create({
    buyerId: String(person._id),
    validUntil: new Date(Date.now() + 300000),
    email,
    phone: '+2687900000' + n,
    active: true,
    role: n === 1 ? 'verifier' : 'officer',
    decide: n === 2,
  });
  const mail = jest.spyOn(EmailService, 'sendOtp').mockResolvedValue(true);
  const sms = jest.spyOn(SmsService, 'sendOtp').mockResolvedValue(true);
  await request(app)
    .post(base + '/staff/code')
    .set('Authorization', jwt)
    .send({ role })
    .expect(200);
  const proof = { role, emailCode: mail.mock.calls.at(-1)![1], smsCode: sms.mock.calls.at(-1)![1] };
  await request(app)
    .post(base + '/staff/session')
    .set('Authorization', jwt)
    .send({ role, emailCode: proof.emailCode })
    .expect(400);
  const res = await request(app)
    .post(base + '/staff/session')
    .set('Authorization', jwt)
    .send(proof)
    .expect(200);
  await request(app)
    .post(base + '/staff/session')
    .set('Authorization', jwt)
    .send(proof)
    .expect(400);
  expect(res.body.data.role).toBe(role);
  return jwt;
}
beforeAll(async () => {
  process.env.PERMIT_DOCUMENT_KEY = randomBytes(32).toString('base64');
  await connectLedgerTestDb();
  token = await artist(1);
  other = await artist(2);
  standard = await artist(3, false);
  reviewer = await staff(1);
  officer = await staff(2);
  second = await staff(3);
  pic = await sharp({ create: { width: 200, height: 200, channels: 3, background: 'orange' } })
    .png()
    .toBuffer();
}, 90000);
afterAll(async () => {
  jest.restoreAllMocks();
  await disconnectTestDb();
});
it('is closed by default, requires an entertainer, valid dates and consent, and isolates staff credentials', async () => {
  await request(app).get(mine).expect(401);
  await get(mine, standard).expect(403);
  await post(mine, token, { ...data, category: 'Comedian' }).expect(400);
  const key = process.env.PERMIT_DOCUMENT_KEY;
  delete process.env.PERMIT_DOCUMENT_KEY;
  await get(mine, token).expect(503);
  process.env.PERMIT_DOCUMENT_KEY = key;
  await get(cases, token).expect(403);
  await post(mine, token, { ...data, consent: false }).expect(400);
  await post(mine, token, { ...data, departure: '2099-03-09' }).expect(400);
});
it('enforces assignment, version review, correction, separate decisions, revocation and file deletion', async () => {
  const created = (await post(mine, token, data).expect(200)).body.data;
  const m = mine + '/' + created.id,
    s = cases + '/' + created.id,
    file = '/files/passport';
  let revision = 0;
  const update = async (t: string, action: string, params = {}, status = 200) => {
    const res = await post(t === token ? m : s, t, { revision, action, ...params }).expect(status);
    if (status === 200) revision = res.body.data.revision;
  };
  const upload = async (kind: string, bytes = pic, status = 200) => {
    const res = await request(app)
      .post(m + '/files/' + kind)
      .set('Authorization', token)
      .field('revision', revision)
      .attach('document', bytes, 'test.png')
      .expect(status);
    if (status === 200) revision = res.body.data.revision;
  };
  await get(m, other).expect(404);
  await get(s, reviewer).expect(404);
  await update(token, 'submit', {}, 400);
  await upload('passport', Buffer.from('invalid'), 400);
  for (const k of ['passport', 'photo', 'clearance']) await upload(k);
  const stored = await Vault.findOne({ application: created.id, kind: 'passport' }).select('+bytes').orFail();
  expect(stored.bytes.subarray(0, 2).toString('hex')).not.toBe('ffd8');
  expect((await Application.findById(created.id).orFail()).legal).not.toContain(data.legal);
  await get(m + file, other).expect(404);
  await update(token, 'submit');
  await get(s + file, reviewer).expect(403);
  await get(s + file, officer).expect(404);
  expect((await get(cases, reviewer)).body.data.items[0]).not.toHaveProperty('arrival');
  await Staff.updateOne({ email: 'office1@example.test' }, { email: 'artist1@example.test' });
  await get(s, reviewer).expect(403);
  await Staff.updateOne({ email: 'artist1@example.test' }, { email: 'office1@example.test' });
  await update(reviewer, 'claim');
  await post(s, reviewer, { revision: 0, action: 'forward' }).expect(409);
  await update(reviewer, 'verify', { kind: 'passport' }, 409);
  for (const kind of ['passport', 'photo', 'clearance']) {
    await get(s + '/files/' + kind, reviewer)
      .expect('Cache-Control', /no-store/)
      .expect('Content-Type', /image\/jpeg/)
      .expect(200);
    await update(reviewer, 'verify', { kind });
  }
  await update(reviewer, 'approve', {}, 403);
  await update(reviewer, 'forward');
  await get(s + file, reviewer).expect(403);
  await get(s + file, officer).expect(403);
  const claims = await Promise.all([
    post(s, officer, { revision, action: 'claim' }),
    post(s, officer, { revision, action: 'claim' }),
  ]);
  expect(claims.map((r) => r.status).sort()).toEqual([200, 409]);
  revision++;
  await get(s + file, second).expect(404);
  await update(officer, 'request', { kind: 'passport', note: 'Unclear portrait' });
  expect((await get(m, token)).body.data.slots[0].reason).toEqual('Unclear portrait');
  await get(s + file, officer).expect(403);
  await upload('photo', pic, 403);
  await upload('passport');
  await update(token, 'submit');
  await update(reviewer, 'verify', { kind: 'passport' }, 409);
  await get(s + file, reviewer).expect(200);
  await update(reviewer, 'verify', { kind: 'passport' });
  await update(reviewer, 'forward');
  await update(officer, 'approve', {}, 409);
  for (const kind of ['passport', 'photo', 'clearance']) await get(s + '/files/' + kind, officer).expect(200);
  await Staff.updateOne({ email: 'office2@example.test' }, { decide: false });
  await update(officer, 'approve', {}, 403);
  await Staff.updateOne({ email: 'office2@example.test' }, { decide: true });
  await update(officer, 'approve');
  await update(officer, 'issue', { reference: 'PILOT-001' });
  expect(await Vault.countDocuments({ application: created.id })).toBe(0);
  expect(await Log.countDocuments({ action: 'Viewed document', application: created.id })).toBe(7);
  expect((await get(m, token)).body.data.reference).toBe('PILOT-001');
  expect(JSON.stringify(await Notification.find())).not.toMatch(/Unclear portrait|Demo Legal Name|PILOT-001/);
  await Staff.updateOne({ email: 'office2@example.test' }, { active: false });
  await get(s, officer).expect(403);
  await Staff.updateOne({ email: 'office2@example.test' }, { active: true });
}, 60000);
it('lets the applicant withdraw and prevents reopening', async () => {
  const c = (await post(mine, token, data)).body.data;
  await post(mine + '/' + c.id, token, { revision: 0, action: 'withdraw' }).expect(200);
  await post(mine + '/' + c.id, token, { revision: 1, action: 'submit' }).expect(409);
});

it('limits requests to the event owner and requires artist consent and verification before releasing files', async () => {
  process.env.R2_PUBLIC_URL = 'https://cdn.example.test';
  const artist = await Buyer.findOne({ email: 'artist1@example.test' }).orFail();
  const id = String(artist._id);
  await Buyer.updateOne(
    { _id: id },
    { avatarUrl: 'https://cdn.example.test/buyers/' + id + '/avatar/1796814207471-avatar.jpg' },
  );
  const { vendorId, eventId } = await seedPublishedEvent();
  const org = 'Bearer ' + (await seedVendorSessionToken(vendorId));
  const path = base + '/organizer/' + id;
  await get(path, standard).expect(403);
  await post(path, 'Bearer ' + (await seedVendorSessionToken('another')), { eventId }).expect(403);
  const listing = (await get(path, org).expect(200)).body.data;
  const { date } = listing.events[0];
  await post(path, org, { eventId }).expect(200);
  await post(path, org, { eventId }).expect(409);
  const queue = (await get(mine, token)).body.data;
  const incoming = queue.requests[0];
  expect(queue.items.map((c: any) => c.id)).not.toContain(incoming._id);
  await get(mine + '/' + incoming._id, token).expect(404);
  await get(cases + '/' + incoming._id, officer).expect(404);
  await get(cases + '/' + incoming._id, reviewer).expect(404);
  expect(incoming.organization).toBe('Fixture ' + vendorId);
  expect((await get(mine, other)).body.data.requests).toEqual([]);
  const decline = base + '/requests/' + incoming._id + '/decline';
  await post(decline, other, {}).expect(409);
  const draft = { ...data, event: undefined, arrival: date, departure: date, requestId: incoming._id };
  await post(mine, other, draft).expect(409);
  const c = (await post(mine, token, draft).expect(200)).body.data;
  await post(decline, token, {}).expect(409);
  const m = mine + '/' + c.id,
    s = cases + '/' + c.id;
  let revision = 0;
  const action = async (t: string, action: string, status = 200, kind?: string) => {
    await post(t === token ? m : s, t, { revision, action, kind }).expect(status);
    if (status === 200) revision++;
  };
  await action(token, 'approve-request', 400);
  const kinds = ['passport', 'photo', 'clearance'];
  for (const kind of kinds)
    await request(app)
      .post(m + '/files/' + kind)
      .set('Authorization', token)
      .field('revision', revision++)
      .attach('document', pic, 'sample.png')
      .expect(200);
  await action(token, 'submit', 403);
  await get(s, officer).expect(404);
  await get(s, reviewer).expect(404);
  await action(token, 'approve-request');
  const row = (await get(cases, officer)).body.data.items.find((r: any) => r.id === c.id);
  expect(row.state).toBe('Awaiting verification');
  expect(row.arrival).toBeUndefined();
  await action(officer, 'claim', 403);
  await get(s + '/files/passport', officer).expect(403);
  await action(reviewer, 'claim');
  for (const kind of kinds) {
    await get(s + '/files/' + kind, reviewer).expect(200);
    await action(reviewer, 'verify', 200, kind);
  }
  await action(officer, 'claim');
  await get(s + '/files/passport', officer).expect(200);
  await get(m + '/files/passport', org).expect(401);
  await get(s + '/files/passport', org).expect(401);
  const statuses = async () => (await get(path, org)).body.data.requests;
  expect(await statuses()).toEqual([{ eventId, event: incoming.event, date, status: 'Approved' }]);
  await action(token, 'withdraw');
  expect((await statuses())[0].status).toBe('Withdrawn');
  expect(await Vault.countDocuments({ application: c.id })).toBe(0);
  const another = await seedPublishedEvent();
  const altOrg = 'Bearer ' + (await seedVendorSessionToken(another.vendorId));
  await post(path, altOrg, { eventId: another.eventId }).expect(200);
  const req = (await get(mine, token)).body.data.requests[0];
  for (const eid of [eventId, another.eventId]) {
    const existing = (await post(mine, token, { ...draft, eventId: eid, requestId: undefined }).expect(200))
      .body.data;
    await post(mine + '/' + existing.id, token, {
      revision: 0,
      action: 'link-request',
      requestId: req._id,
    }).expect(eid === eventId ? 409 : 200);
  }
  expect((await get(path, altOrg)).body.data.requests[0].status).toBe('Pending');
}, 30000);
it('keeps training cases scoped to one artist and rejects file uploads and access from live reviewers', async () => {
  const exercise = {
    permitTrainingUntil: new Date(Date.now() + 120000),
    socialSuspendedAt: new Date(),
    password: 'testpassword',
  };
  const applicant = await Buyer.create({
    ...exercise,
    email: 'practice@example.test',
    name: 'Training only',
    accountRole: 'entertainer',
    performer: { categories: ['DJ'], country: 'South Africa' },
  });
  const login = await request(app)
    .post('/api/public/auth/login')
    .send({ identifier: applicant.email, password: exercise.password, accountRole: 'entertainer' })
    .expect(200);
  const other = 'Bearer ' + login.body.data.accessToken;
  await get('/api/entertainers/me', other).expect(200);
  await get('/api/entertainers/me/library', other).expect(401);
  await get('/api/public/my-tickets', other).expect(401);
  await request(app)
    .get('/api/entertainers/profile/' + applicant._id)
    .expect(404);
  await get(cases, other).expect(403);
  await post(base + '/staff/code', other, { role: 'officer' }).expect(403);
  const trainingArtist = String(applicant._id);
  await Staff.updateOne({ email: 'office2@example.test' }, { active: false });
  expect((await get(mine, other)).body.data.accepting).toBe(false);
  await post(mine, other, data).expect(409);
  const accounts = [];
  for (const role of ['verifier', 'officer']) {
    const email = role + '@example.test';
    const user = await Buyer.create({ ...exercise, email });
    const jwt = 'Bearer ' + BuyerAuthService.signToken(user);
    await Staff.create({
      buyerId: String(user._id),
      email,
      trainingArtist,
      validUntil: new Date(Date.now() + 300000),
      active: true,
      role,
      decide: role === 'officer',
    });
    await post(base + '/staff/code', jwt, { role }).expect(200);
    accounts.push(jwt);
  }
  const trainer = await Buyer.create({
    ...exercise,
    email: 'org@example.test',
    name: 'Training Events',
    permitOrganizerTarget: trainingArtist,
  });
  const org = 'Bearer ' + BuyerAuthService.signToken(trainer);
  const path = base + '/organizer/training';
  await get(path, accounts[0]!).expect(403);
  await get(path, org).expect(200);
  await post(path, org, { event: 'Sample', date: data.arrival }).expect(200);
  const pending = (await get(mine, other)).body.data.requests[0];
  const decline = base + '/requests/' + pending._id + '/decline';
  await post(decline, other, {}).expect(200);
  await post(decline, other, {}).expect(409);
  expect((await get(path, org)).body.data.requests[0].status).toBe('Declined');
  await get(mine, accounts[0]!).expect(403);
  await post(base + '/staff/code', accounts[0]!, { role: 'officer' }).expect(403);
  expect((await get(mine, token)).body.data.accepting).toBe(false);
  const row = (await post(mine, other, data).expect(200)).body.data;
  expect(row.training).toBe(true);
  const m = mine + '/' + row.id;
  await request(app)
    .post(m + '/files/passport')
    .set('Authorization', other)
    .field('revision', 0)
    .attach('document', pic, 'a.png')
    .expect(400);
  let revision = 0;
  for (const kind of ['passport', 'photo', 'clearance'])
    await post(m + '/files/' + kind, other, { revision: revision++ }).expect(200);
  await post(m, other, { revision, action: 'submit' }).expect(200);
  expect((await get(cases, accounts[0]!)).body.data.items.map((v: any) => v.id)).toEqual([row.id]);
  expect((await get(cases, reviewer)).body.data.items.map((v: any) => v.id)).not.toContain(row.id);
  await request(app)
    .delete(base + '/staff/session')
    .set('Authorization', accounts[0]!)
    .expect(200);
  await get(cases, accounts[0]!).expect(401);
  await Staff.updateOne({ email: 'officer@example.test' }, { validUntil: new Date(0) });
  await get(cases, accounts[1]!).expect(403);
  await Buyer.collection.updateOne({ _id: applicant._id }, { $set: { permitTrainingUntil: new Date(0) } });
  await get(mine, other).expect(401);
  await request(app)
    .post('/api/public/auth/login')
    .send({ identifier: applicant.email, password: exercise.password })
    .expect(403);
}, 30000);
