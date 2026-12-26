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
  await Staff.create({
    name: 'Officer ' + n,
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
    .send({ email })
    .expect(200);
  const proof = { email, emailCode: mail.mock.calls.at(-1)![1], smsCode: sms.mock.calls.at(-1)![1] };
  await request(app)
    .post(base + '/staff/session')
    .send({ email, emailCode: proof.emailCode })
    .expect(400);
  const res = await request(app)
    .post(base + '/staff/session')
    .send(proof)
    .expect(200);
  await request(app)
    .post(base + '/staff/session')
    .send(proof)
    .expect(400);
  return 'Bearer ' + res.body.data.token;
}
beforeAll(async () => {
  process.env.PERMIT_PILOT = '1';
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
  delete process.env.PERMIT_PILOT;
  await get(mine, token).expect(404);
  process.env.PERMIT_PILOT = '1';
  await get(mine, standard).expect(403);
  await post(mine, token, { ...data, category: 'Comedian' }).expect(400);
  const key = process.env.PERMIT_DOCUMENT_KEY;
  delete process.env.PERMIT_DOCUMENT_KEY;
  await get(mine, token).expect(503);
  process.env.PERMIT_DOCUMENT_KEY = key;
  await get(cases, token).expect(401);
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
  await get(s, reviewer).expect(404);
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
  await get(s, officer).expect(401);
}, 60000);
it('lets the applicant withdraw and prevents reopening', async () => {
  const c = (await post(mine, token, data)).body.data;
  await post(mine + '/' + c.id, token, { revision: 0, action: 'withdraw' }).expect(200);
  await post(mine + '/' + c.id, token, { revision: 1, action: 'submit' }).expect(409);
});
