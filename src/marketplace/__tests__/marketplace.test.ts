import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import router from '../routes';
import { Event } from '@models/event.model';
import * as multipart from '@services/multipartImage.service';
import {
  MarketApplication,
  MarketCertificate,
  MarketOpportunity,
  MarketProfile,
  MarketExperiencePhoto,
} from '../models';
import { Notification } from '@models/notification.model';
import { NotificationService } from '@services/notification.service';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { ServiceCategory } from '@models/serviceCategory.model';
import {
  connectLedgerTestDb,
  clearTestDb,
  disconnectTestDb,
} from '../../__tests__/helpers/mongo';
import { TicketsAuthService } from '@services/ticketsAuth.service';

jest.mock('@services/ticketsAuth.service', () => ({
  TicketsAuthService: { verifyAndResolveSession: jest.fn() },
  SessionAuthError: class extends Error {},
}));
const app = express();
app.use(express.json({ limit: '10mb' }));
app.use('/api/marketplace', router);
const organiser = new mongoose.Types.ObjectId();
const provider = new mongoose.Types.ObjectId();
const stranger = new mongoose.Types.ObjectId();
const endpoint = '/api/marketplace';
const profile = {
  businessName: 'Craft studio',
  contactName: 'A Provider',
  email: 'provider@example.com',
  phone: '+26878422613',
  country: 'ZA',
  regions: ['Gauteng'],
  categories: ['Crafts'],
  currentMarkets: 'City market',
  desiredMarkets: 'Night market',
  marketTypes: ['Night Markets'],
  availability: ['Saturdays'],
  stall: {
    size: '2 × 2 m',
    power: true,
    water: false,
    shelter: true,
    ownGazebo: false,
  },
  sellsFood: false,
};
const opportunity = {
  name: 'Summer market',
  location: 'Mbabane',
  country: 'SZ',
  description: 'Local makers welcome.',
  marketType: 'Weekly Markets',
  categories: ['Crafts'],
  availability: ['Saturdays'],
  dates: ['2099-11-18', '2099-11-25'],
  scope: 'date',
  applicationDeadline: '2099-11-10T12:00:00Z',
  paymentDeadline: '2099-11-12T12:00:00Z',
  stallTypes: [{ name: 'Standard Stall', price: 100, spaces: 1, ticketsIncluded: 0 }],
  stall: profile.stall,
  currency: 'SZL',
  feeTiers: [],
  optionalCharges: [],
  cancellationTerms: 'Refund before deadline.',
  requiredCertificates: [],
  foodCertificates: [],
};
const auth = (req: request.Test, who: mongoose.Types.ObjectId = provider) =>
  req.set('Authorization', 'Bearer ' + who);
const photosFor = (who: mongoose.Types.ObjectId) => Array.from({ length: 6 }, (_, index) => `https://cdn.example.com/${who}/${index}.jpg`);
const createProfile = async (who = provider, overrides = {}) => {
  const experiencePhotos = photosFor(who);
  for (const url of experiencePhotos) await MarketExperiencePhoto.updateOne({ url }, { ownerId: who, url }, { upsert: true });
  const res = await auth(request(app).post(endpoint + '/profiles'), who).send({
    ...profile,
    experiencePhotos,
    ...overrides,
  });
  expect(res.status).toBe(200);
  return res.body.data._id as string;
};
const createOpportunity = async (overrides = {}) => {
  const res = await auth(
    request(app).post(endpoint + '/manage/opportunities'),
    organiser,
  ).send({ ...opportunity, ...overrides });
  expect(res.status).toBe(200);
  const marketId = res.body.data._id as string;
  const publish = await auth(
    request(app).patch(
      endpoint + '/manage/opportunities/' + marketId + '/status',
    ),
    organiser,
  ).send({ status: 'published' });
  expect(publish.status).toBe(200);
  return marketId;
};
const apply = (
  marketId: string,
  profileId: string,
  date = '2099-11-18',
  who = provider,
  extra = {},
) =>
  auth(
    request(app).post(endpoint + '/opportunities/' + marketId + '/apply'),
    who,
  ).send({ profileId, date, stallType: 'Standard Stall', ...extra });
const upload = (profileId: string, expiresAt = '2099-11-19', who = provider) =>
  auth(
    request(app).post(endpoint + '/profiles/' + profileId + '/certificates'),
    who,
  ).send({
    type: 'coa',
    name: 'private.pdf',
    mime: 'application/pdf',
    file: Buffer.from('%PDF-1.7 test certificate').toString('base64'),
    expiresAt,
  });

beforeAll(connectLedgerTestDb, 120000);
afterEach(async () => {
  await clearTestDb();
  jest.restoreAllMocks();
});
afterAll(disconnectTestDb);
beforeEach(async () => {
  jest
    .mocked(TicketsAuthService.verifyAndResolveSession)
    .mockImplementation(async (token: string) => ({
      vendorId: token,
      userId: token,
      userType: token === 'sub-user' ? 'sub-user' : 'vendor',
      isSuperAdmin: token === String(stranger),
    }));
  await Vendor.collection.insertMany([
    {
      _id: organiser,
      businessName: 'Market organiser',
      slug: 'organiser',
      operatorType: 'events',
    },
    {
      _id: provider,
      businessName: 'Provider',
      slug: 'provider',
      operatorType: 'services',
    },
    { _id: stranger, businessName: 'Admin', slug: 'admin' },
  ]);
});
it('publishes, searches literal text, filters fees and dates and sorts by the next trading date', async () => {
  const first = await createOpportunity();
  await createOpportunity({
    name: 'Earlier',
    dates: ['2099-10-10'],
    applicationDeadline: '2099-10-01',
    paymentDeadline: '2099-10-02',
    stallTypes: [{ name: 'Standard Stall', price: 50, spaces: 1, ticketsIncluded: 0 }],
  });
  const list = await request(app).get(endpoint + '/opportunities');
  expect(list.status).toBe(200);
  expect(list.body.data.items.map((x: any) => x.name)).toEqual([
    'Earlier',
    'Summer market',
  ]);
  const filtered = await request(app)
    .get(endpoint + '/opportunities')
    .query({
      date: '2099-11-18',
      currency: 'SZL',
      minFee: 75,
      maxFee: 150,
      category: 'Crafts',
      availability: 'Saturdays',
      available: true,
    });
  expect(filtered.body.data.items.map((x: any) => x._id)).toEqual([first]);
  const literal = await request(app)
    .get(endpoint + '/opportunities')
    .query({ search: '.*' });
  expect(literal.body.data.items).toEqual([]);
  expect(
    (
      await request(app)
        .get(endpoint + '/opportunities')
        .query({ maxFee: 100 })
    ).status,
  ).toBe(400);
});
it('keeps an opportunity available when a later trading date has capacity', async () => {
  const marketId = await createOpportunity();
  const profileId = await createProfile();
  const approve = async (date: string) => {
    const application = await apply(marketId, profileId, date);
    expect(application.status).toBe(200);
    const reviewed = await auth(
      request(app).patch(
        endpoint + '/manage/applications/' + application.body.data._id,
      ),
      organiser,
    ).send({ status: 'approved' });
    expect(reviewed.status).toBe(200);
  };
  const available = async (date?: string) => {
    const response = await request(app)
      .get(endpoint + '/opportunities')
      .query({ available: true, ...(date ? { date } : {}) });
    expect(response.status).toBe(200);
    return response.body.data.items;
  };
  await approve('2099-11-18');
  const items = await available();
  expect(items.map((item: any) => item._id)).toEqual([marketId]);
  expect(items[0]).toMatchObject({
    nextTradingDate: '2099-11-18',
    approvedProviders: 1,
    remainingCapacity: 0,
  });
  expect(await available('2099-11-18')).toHaveLength(0);
  expect(await available('2099-11-25')).toHaveLength(1);
  await approve('2099-11-25');
  expect(await available()).toHaveLength(0);
});
it('enforces profile ownership and private document access, including authorised admins', async () => {
  const profileId = await createProfile();
  const uploaded = await upload(profileId);
  expect(uploaded.status).toBe(200);
  const certificateId = uploaded.body.data._id;
  expect(
    (await request(app).get(endpoint + '/certificates/' + certificateId))
      .status,
  ).toBe(401);
  expect(
    (
      await auth(
        request(app).get(endpoint + '/certificates/' + certificateId),
        organiser,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await auth(
        request(app).get(endpoint + '/certificates/' + certificateId),
        stranger,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await auth(
        request(app).put(endpoint + '/profiles/' + profileId),
        organiser,
      ).send({ ...profile, experiencePhotos: photosFor(provider) })
    ).status,
  ).toBe(404);
  const profiles = await auth(request(app).get(endpoint + '/profiles'));
  expect(profiles.body.data.certificates[0].file).toBeUndefined();
  expect(
    (await auth(request(app).get(endpoint + '/profiles'), organiser)).body.data
      .items,
  ).toEqual([]);
});
it('uses an immutable application snapshot, permits per-market adjustments and blocks duplicate active applications per date', async () => {
  const profileId = await createProfile();
  const marketId = await createOpportunity();
  const response = await apply(marketId, profileId, '2099-11-18', provider, {
    overrides: { ...profile, experiencePhotos: photosFor(provider), contactName: 'Market contact' },
  });
  expect(response.status).toBe(200);
  expect(response.body.data.profile.contactName).toBe('Market contact');
  expect((await MarketProfile.findById(profileId))!.contactName).toBe(
    'A Provider',
  );
  const duplicate = await Promise.all([
    apply(marketId, profileId),
    apply(marketId, profileId),
  ]);
  expect(duplicate.map((r) => r.status)).toEqual([409, 409]);
  expect((await apply(marketId, profileId, '2099-11-25')).status).toBe(200);
  expect((await apply(marketId, profileId, '2099-12-01')).status).toBe(400);
  expect(
    (await apply(marketId, profileId, '2099-11-25', organiser)).status,
  ).toBe(404);
  const applications = await auth(request(app).get(endpoint + '/applications'));
  expect(applications.body.data.items).toHaveLength(2);
  expect(applications.body.data.items[0].opportunityId.name).toBe(
    'Summer market',
  );
});
it('shows actionable missing/expired certificate errors and attaches only relevant private documents', async () => {
  const profileId = await createProfile(provider, { sellsFood: true });
  const marketId = await createOpportunity({ foodCertificates: ['coa'] });
  const missing = await apply(marketId, profileId);
  expect(missing.status).toBe(422);
  expect(missing.body.message).toContain('certificates.coa');
  await upload(profileId, '2000-01-01');
  expect((await apply(marketId, profileId)).body.message).toContain('expired');
  const replacement = await upload(profileId);
  expect(replacement.status).toBe(200);
  expect(
    await MarketCertificate.countDocuments({ profileId, active: true }),
  ).toBe(1);
  const applied = await apply(marketId, profileId);
  expect(applied.status).toBe(200);
  expect(applied.body.data.certificates).toEqual([replacement.body.data._id]);
  expect(
    (
      await auth(
        request(app).get(
          endpoint + '/certificates/' + replacement.body.data._id,
        ),
        organiser,
      )
    ).status,
  ).toBe(200);
  // Profile replacement/removal cannot mutate the certificate version already submitted.
  await upload(profileId, '2099-12-01');
  await auth(
    request(app).delete(
      endpoint + '/certificates/' + replacement.body.data._id,
    ),
  );
  expect(
    (
      await auth(
        request(app).get(
          endpoint + '/certificates/' + replacement.body.data._id,
        ),
        organiser,
      )
    ).status,
  ).toBe(200);
});
it('prevents capacity oversubscription under concurrent approval and atomically notifies providers', async () => {
  const marketId = await createOpportunity();
  const first = await createProfile();
  const second = await createProfile(provider, {
    businessName: 'Second studio',
  });
  const a = await apply(marketId, first);
  const b = await apply(marketId, second);
  const review = (applicationId: string) =>
    auth(
      request(app).patch(endpoint + '/manage/applications/' + applicationId),
      organiser,
    ).send({ status: 'approved', message: 'Welcome' });
  const results = await Promise.all([
    review(a.body.data._id),
    review(b.body.data._id),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await MarketApplication.countDocuments({ status: 'approved' })).toBe(
    1,
  );
  expect(
    await Notification.countDocuments({ type: 'market_application' }),
  ).toBe(1);
  const approved = await MarketApplication.findOne({ status: 'approved' });
  expect(approved!.paymentStatus).toBe('due');
  const paid = await auth(
    request(app).patch(endpoint + '/manage/applications/' + approved!._id),
    organiser,
  ).send({ paymentStatus: 'paid' });
  expect(paid.status).toBe(200);
  expect(
    await Notification.countDocuments({ type: 'market_application' }),
  ).toBe(2);
  const publicList = await request(app)
    .get(endpoint + '/opportunities')
    .query({ available: true, date: '2099-11-18' });
  expect(publicList.body.data.items).toHaveLength(0);
  const detail = await request(app).get(
    endpoint + '/opportunities/' + marketId,
  );
  expect(detail.body.data.approvedByScope['2099-11-18']).toBe(1);
});
it('does not let foreign organisers review or change decisions, and allows reapplication after decline', async () => {
  await Vendor.updateOne(
    { _id: provider },
    { $set: { operatorType: 'events' } },
  );
  const marketId = await createOpportunity();
  const profileId = await createProfile();
  const applied = await apply(marketId, profileId);
  expect(
    (
      await auth(
        request(app).get(
          endpoint + '/manage/opportunities/' + marketId + '/applications',
        ),
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await auth(
        request(app).patch(
          endpoint + '/manage/applications/' + applied.body.data._id,
        ),
      ).send({ status: 'approved' })
    ).status,
  ).toBe(404);
  const decline = await auth(
    request(app).patch(
      endpoint + '/manage/applications/' + applied.body.data._id,
    ),
    organiser,
  ).send({ status: 'declined', message: 'Please reapply' });
  expect(decline.status).toBe(200);
  expect((await apply(marketId, profileId)).status).toBe(200);
});
it('enforces pause, close, deadlines, regular trader scope and immutable terms after submission', async () => {
  const profileId = await createProfile();
  const marketId = await createOpportunity({ scope: 'regular' });
  expect((await apply(marketId, profileId)).body.data.scopeKey).toBe('regular');
  expect((await apply(marketId, profileId, '2099-11-25')).status).toBe(409);
  const edit = await auth(
    request(app).put(endpoint + '/manage/opportunities/' + marketId),
    organiser,
  ).send({ ...opportunity, scope: 'regular', stallTypes: [{ name: 'Standard Stall', price: 999, spaces: 1, ticketsIncluded: 0 }] });
  expect(edit.status).toBe(409);
  const permittedEdit = await auth(
    request(app).put(endpoint + '/manage/opportunities/' + marketId),
    organiser,
  ).send({
    ...opportunity,
    scope: 'regular',
    description: 'Updated description',
  });
  expect(permittedEdit.status).toBe(200);
  const nextProfile = await createProfile(provider, {
    businessName: 'Third studio',
  });
  await auth(
    request(app).patch(
      endpoint + '/manage/opportunities/' + marketId + '/status',
    ),
    organiser,
  ).send({ status: 'paused' });
  expect((await apply(marketId, nextProfile)).status).toBe(409);
  expect(
    (await request(app).get(endpoint + '/opportunities')).body.data.items,
  ).toEqual([]);
  await auth(
    request(app).patch(
      endpoint + '/manage/opportunities/' + marketId + '/status',
    ),
    organiser,
  ).send({ status: 'published' });
  await MarketOpportunity.updateOne(
    { _id: marketId },
    { applicationDeadline: new Date('2000-01-01') },
  );
  expect((await apply(marketId, nextProfile)).status).toBe(409);
  await auth(
    request(app).patch(
      endpoint + '/manage/opportunities/' + marketId + '/status',
    ),
    organiser,
  ).send({ status: 'closed' });
  expect(
    (
      await auth(
        request(app).patch(
          endpoint + '/manage/opportunities/' + marketId + '/status',
        ),
        organiser,
      ).send({ status: 'published' })
    ).status,
  ).toBe(409);
});
it('allows ticket quantity corrections while preserving submitted application terms', async () => {
  const marketId = await createOpportunity();
  const profileId = await createProfile();
  await MarketOpportunity.updateOne({ _id: marketId }, { $unset: { 'stallTypes.0.ticketsIncluded': 1 } });
  const submitted = await apply(marketId, profileId);
  expect(submitted.status).toBe(200);
  const edit = (ticketsIncluded: number, price = 100) => auth(
    request(app).put(endpoint + '/manage/opportunities/' + marketId), organiser,
  ).send({ ...opportunity, description: 'Updated description', stallTypes: [{ name: 'Standard Stall', price, spaces: 1, ticketsIncluded }] });
  expect((await edit(2, 999)).status).toBe(409);
  const result = await edit(2);
  expect(result.status).toBe(200);
  expect(result.body.data.stallTypes[0].ticketsIncluded).toBe(2);
  const existing = await MarketApplication.findById(submitted.body.data._id).lean();
  expect(existing!.terms.ticketsIncluded).toBeUndefined();
  const nextProfile = await createProfile(provider, { businessName: 'Another studio' });
  const next = await apply(marketId, nextProfile);
  expect(next.status).toBe(200);
  expect(next.body.data.terms.ticketsIncluded).toBe(2);
  expect((await edit(0)).status).toBe(200);
  expect((await MarketApplication.findById(next.body.data._id).lean())!.terms.ticketsIncluded).toBe(2);
});
it('updates an expired application deadline without changing submitted applications', async () => {
  const profileId = await createProfile();
  const marketId = await createOpportunity();
  const submitted = await apply(marketId, profileId);
  expect(submitted.status).toBe(200);
  await MarketOpportunity.updateOne({ _id: marketId }, { applicationDeadline: new Date('2000-01-01'), paymentDeadline: new Date('2000-01-02') });
  const path = endpoint + '/manage/opportunities/' + marketId + '/application-deadline';
  expect((await auth(request(app).patch(path), provider).send({ paymentDeadline: '2099-11-16T12:00:00Z', applicationDeadline: '2099-11-11T12:00:00Z' })).status).toBe(403);
  expect((await auth(request(app).patch(path), organiser).send({ paymentDeadline: '2099-11-16T12:00:00Z', applicationDeadline: '2000-01-01' })).status).toBe(400);
  expect((await auth(request(app).patch(path), organiser).send({ paymentDeadline: '2099-11-16T12:00:00Z', applicationDeadline: '2099-11-26T00:00:00Z' })).status).toBe(400);
  expect((await MarketOpportunity.findById(marketId).lean())?.applicationDeadline?.toISOString()).toBe('2000-01-01T00:00:00.000Z');
  expect((await auth(request(app).patch(path), organiser).send({ applicationDeadline: '2099-11-13T12:00:00Z', paymentDeadline: '2000-01-02' })).status).toBe(400);
  expect((await auth(request(app).patch(path), organiser).send({ applicationDeadline: '2099-11-13T12:00:00Z', paymentDeadline: '2099-11-12T12:00:00Z' })).status).toBe(400);
  expect((await auth(request(app).patch(path), organiser).send({ applicationDeadline: '2099-11-13T12:00:00Z', paymentDeadline: '2099-11-19T12:00:00Z' })).status).toBe(400);
  expect((await auth(request(app).patch(path), stranger).send({ paymentDeadline: '2099-11-16T12:00:00Z', applicationDeadline: '2099-11-13T12:00:00Z' })).status).toBe(200);
  expect((await auth(request(app).patch(endpoint + '/manage/opportunities/' + marketId + '/status'), organiser).send({ status: 'paused' })).status).toBe(200);
  expect((await auth(request(app).patch(endpoint + '/manage/opportunities/' + marketId + '/status'), organiser).send({ status: 'published' })).status).toBe(200);
  const saved = await MarketApplication.findById(submitted.body.data._id).lean();
  expect(saved?.terms.paymentDeadline?.toISOString()).toBe('2099-11-12T12:00:00.000Z');
  expect(saved?.status).toBe(submitted.body.data.status);
  expect(String(saved?.opportunityId)).toBe(marketId);
  const listing = await request(app).get(endpoint + '/opportunities');
  expect(listing.body.data.items[0].applicationDeadline).toBe('2099-11-13T12:00:00.000Z');
  const nextProfile = await createProfile(provider, { businessName: 'Another studio' });
  const next = await apply(marketId, nextProfile);
  expect(next.status).toBe(200);
  expect(next.body.data.terms.paymentDeadline).toBe('2099-11-16T12:00:00.000Z');
  expect(listing.body.data.items[0].paymentDeadline).toBe('2099-11-16T12:00:00.000Z');
});
it('reopens after the first trading date while preserving existing application terms', async () => {
  const profileId = await createProfile(provider);
  const marketId = await createOpportunity();
  const submitted = await apply(marketId, profileId);
  expect(submitted.status).toBe(200);
  await MarketOpportunity.updateOne({ _id: marketId }, { dates: ['2000-01-01', '2099-11-18', '2099-11-25'], applicationDeadline: new Date('2000-01-01'), paymentDeadline: new Date('2000-01-01') });
  const path = endpoint + '/manage/opportunities/' + marketId + '/application-deadline';
  expect((await auth(request(app).patch(path), organiser).send({ applicationDeadline: '2099-11-20T12:00:00Z', paymentDeadline: '2099-11-26T00:00:00Z' })).status).toBe(400);
  expect((await auth(request(app).patch(path), organiser).send({ applicationDeadline: '2099-11-20T12:00:00Z', paymentDeadline: '2099-11-24T12:00:00Z' })).status).toBe(200);
  expect((await auth(request(app).patch(endpoint + '/manage/opportunities/' + marketId + '/status'), organiser).send({ status: 'paused' })).status).toBe(200);
  expect((await auth(request(app).patch(endpoint + '/manage/opportunities/' + marketId + '/status'), organiser).send({ status: 'published' })).status).toBe(200);
  const saved = await MarketApplication.findById(submitted.body.data._id).lean();
  expect(saved?.status).toBe(submitted.body.data.status);
  expect(saved?.terms.paymentDeadline?.toISOString()).toBe('2099-11-12T12:00:00.000Z');
  const next = await apply(marketId, await createProfile(provider, { businessName: 'Next studio' }));
  expect(next.status).toBe(200);
  expect(next.body.data.terms.paymentDeadline).toBe('2099-11-24T12:00:00.000Z');
});
it('rejects unknown input, invalid regions, forged file types, missing authentication and sub-user tokens', async () => {
  expect(
    (
      await request(app)
        .post(endpoint + '/profiles')
        .send(profile)
    ).status,
  ).toBe(401);
  expect(
    (
      await request(app)
        .get(endpoint + '/profiles')
        .set('Authorization', 'Bearer sub-user')
    ).status,
  ).toBe(403);
  expect(
    (
      await auth(request(app).post(endpoint + '/profiles')).send({
        ...profile,
        regions: ['Hhohho'],
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await auth(request(app).post(endpoint + '/profiles')).send({
        ...profile,
        ownerId: String(organiser),
      })
    ).status,
  ).toBe(400);
  const profileId = await createProfile();
  expect(
    (
      await auth(request(app).put(endpoint + '/default-profile')).send({
        profileId,
      })
    ).status,
  ).toBe(200);
  expect(
    (await auth(request(app).get(endpoint + '/profiles'))).body.data
      .defaultProfileId,
  ).toBe(profileId);
  const fake = await auth(
    request(app).post(endpoint + '/profiles/' + profileId + '/certificates'),
  ).send({
    type: 'coa',
    name: 'evil.pdf',
    mime: 'application/pdf',
    file: Buffer.from('<html>bad</html>').toString('base64'),
  });
  expect(fake.status).toBe(400);
});

it('rolls back an approval if its notification fails instead of reporting success', async () => {
  const marketId = await createOpportunity();
  const profileId = await createProfile();
  const applied = await apply(marketId, profileId);
  const notification = jest
    .spyOn(NotificationService, 'create')
    .mockRejectedValueOnce(new Error('Notification storage unavailable'));
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const response = await auth(
    request(app).patch(
      endpoint + '/manage/applications/' + applied.body.data._id,
    ),
    organiser,
  ).send({ status: 'approved' });
  expect(response.status).toBe(500);
  expect(
    (await MarketApplication.findById(applied.body.data._id))!.status,
  ).toBe('pending');
  expect(await Notification.countDocuments()).toBe(0);
  expect(log).toHaveBeenCalled();
  notification.mockRestore();
  log.mockRestore();
});

describe('signup service category matching', () => {
  it('matches opportunities from both saved categories and excludes unrelated opportunities', async () => {
    await Vendor.updateOne(
      { _id: provider },
      { $set: { serviceCategories: ['sound_hire', 'catering'] } },
    );
    await ServiceCategory.create([
      { value: 'sound_hire', label: 'Sound hire' },
      { value: 'catering', label: 'Catering' },
    ]);
    const sound = await createOpportunity({
      name: 'Sound needed',
      categories: ['Sound hire'],
    });
    const food = await createOpportunity({
      name: 'Caterers needed',
      categories: ['catering'],
    });
    await createOpportunity({ name: 'Crafts only', categories: ['Crafts'] });
    await createOpportunity({
      name: 'Not an exact category',
      categories: ['Catering supplies'],
    });
    const matches = await auth(
      request(app).get(endpoint + '/matched-opportunities'),
    );
    expect(matches.status).toBe(200);
    expect(matches.body.data.items.map((item: any) => item._id).sort()).toEqual(
      [sound, food].sort(),
    );
    const filtered = await auth(
      request(app).get(endpoint + '/matched-opportunities?category=catering'),
    );
    expect(filtered.body.data.items.map((item: any) => item._id)).toEqual([
      food,
    ]);
    // Another account cannot inherit this provider's selections.
    const other = await auth(
      request(app).get(endpoint + '/matched-opportunities'),
      organiser,
    );
    expect(other.body.data.items).toEqual([]);
    const all = await request(app).get(endpoint + '/opportunities');
    expect(all.body.data.items).toHaveLength(4);
  });

  it('requires owner authentication and surfaces lookup failures', async () => {
    expect(
      (await request(app).get(endpoint + '/matched-opportunities')).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .get(endpoint + '/matched-opportunities')
          .set('Authorization', 'Bearer sub-user')
      ).status,
    ).toBe(403);
    jest.spyOn(Vendor, 'findById').mockImplementationOnce(() => {
      throw new Error('Database unavailable');
    });
    const failed = await auth(
      request(app).get(endpoint + '/matched-opportunities'),
    );
    expect(failed.status).toBe(500);
  });
});

it('rejects service-provider creation and management while retaining provider applications', async () => {
  const marketId = await createOpportunity();
  for (const req of [
    request(app).get(endpoint + '/manage/opportunities'),
    request(app)
      .post(endpoint + '/manage/opportunities')
      .send(opportunity),
    request(app)
      .put(endpoint + '/manage/opportunities/' + marketId)
      .send(opportunity),
    request(app)
      .patch(endpoint + '/manage/opportunities/' + marketId + '/status')
      .send({ status: 'paused' }),
    request(app).get(
      endpoint + '/manage/opportunities/' + marketId + '/applications',
    ),
  ])
    expect((await auth(req)).status).toBe(403);
  const profileId = await createProfile();
  expect((await apply(marketId, profileId)).status).toBe(200);
});

it('persists a real Carrot event link and poster, and rejects missing or private event links', async () => {
  const eventId = new mongoose.Types.ObjectId();
  await Event.collection.insertOne({
    _id: eventId,
    name: 'Carrot market',
    status: 'published',
  });
  const marketId = await createOpportunity({
    eventId: String(eventId),
    posterUrl: 'https://cdn.example.com/poster.png',
  });
  const detail = await request(app).get(
    endpoint + '/opportunities/' + marketId,
  );
  expect(detail.body.data.eventId).toBe(String(eventId));
  expect(detail.body.data.posterUrl).toBe('https://cdn.example.com/poster.png');
  await Event.collection.updateOne(
    { _id: eventId },
    { $set: { status: 'draft' } },
  );
  for (const invalidId of [eventId, new mongoose.Types.ObjectId()]) {
    const result = await auth(
      request(app).post(endpoint + '/manage/opportunities'),
      organiser,
    ).send({ ...opportunity, eventId: String(invalidId) });
    expect(result.status).toBe(400);
  }
});
it('processes marketplace photos with crops, enforces roles and releases admission after failure', async () => {
  let sequence = 0;
  const processor = jest.spyOn(multipart, 'uploadMultipartImage').mockImplementation(async () => ({ high: { url: `https://cdn.example.com/high/${++sequence}` } } as any));
  const crop = { left: 1, top: 2, width: 10, height: 12 };
  const bytes = Buffer.from('original photo bytes');
  const post = (path: string, who = provider) => auth(request(app).post(endpoint + path), who)
    .field('posterCrops', JSON.stringify([crop]))
    .attach('poster', bytes, { filename: 'photo.png', contentType: 'image/png' });

  for (const [path, owner] of [['/service-photos', provider], ['/experience-photos', provider], ['/manage/poster', organiser]] as const) {
    const result = await post(path, owner);
    expect(result.status).toBe(200);
    expect(result.body.data.posterUrl).toMatch(/^https:\/\/cdn.example.com\/high\//);
    expect(processor).toHaveBeenLastCalledWith(expect.objectContaining({ buffer: bytes }), expect.stringContaining(`marketplace/${owner}/`), crop);
  }
  const calls = processor.mock.calls.length;
  expect((await post('/service-photos', organiser)).status).toBe(403);
  expect((await post('/manage/poster', provider)).status).toBe(403);
  expect(processor).toHaveBeenCalledTimes(calls);
  processor.mockRejectedValueOnce(new Error('Storage unavailable'));
  expect((await post('/experience-photos')).status).toBe(500);
  expect(await MarketExperiencePhoto.countDocuments({ ownerId: provider })).toBe(1);
  expect((await post('/experience-photos')).status).toBe(200);
});

it('accepts only successfully stored experience photos belonging to the provider', async () => {
  let sequence = 0;
  jest.spyOn(multipart, 'uploadMultipartImage').mockImplementation(async () => ({ high: { url: `https://cdn.example.com/high/${++sequence}` } } as any));
  const uploadPhoto = () => auth(request(app).post(endpoint + '/experience-photos')).attach('poster', Buffer.from('image'), { filename: 'stall.png', contentType: 'image/png' });
  const urls: string[] = [];
  for (let i = 0; i < 6; i++) {
    const result = await uploadPhoto();
    expect(result.status).toBe(200);
    urls.push(result.body.data.posterUrl);
  }
  expect((await auth(request(app).post(endpoint + '/profiles')).send({ ...profile, experiencePhotos: urls.slice(0, 5) })).status).toBe(400);
  expect((await auth(request(app).post(endpoint + '/profiles')).send({ ...profile, experiencePhotos: [...urls.slice(0, 5), 'https://example.com/forged.jpg'] })).status).toBe(400);
  expect((await auth(request(app).post(endpoint + '/profiles'), organiser).send({ ...profile, experiencePhotos: urls })).status).toBe(400);
  expect((await auth(request(app).post(endpoint + '/profiles')).send({ ...profile, experiencePhotos: urls })).status).toBe(200);
});
it('returns the active predefined service catalogue for Marketplace selectors', async () => {
  await ServiceCategory.create([
    { value: 'crafts', label: 'Crafts', isActive: true },
    { value: 'retired', label: 'Retired', isActive: false },
  ]);
  const result = await request(app).get(endpoint + '/options');
  expect(result.status).toBe(200);
  expect(result.body.data.categories.map((c: any) => c.label)).toEqual([
    'Crafts',
  ]);
});

const advertisedService = {
  category: 'tent-hire',
  name: 'Marquee rental',
  description: '6 × 6 m and 12 × 12 m tents',
  photos: ['https://example.com/tent.jpg'],
  serviceArea: 'Manzini and Hhohho',
  availability: 'Weekends, book two weeks ahead',
  pricing: 'SZL 1,500 per weekend for 6 × 6 m',
  deliveryDetails: 'Delivery within Manzini included',
  contactEmail: 'tents@example.com',
  status: 'draft',
};
it('advertises services independently of applications with private drafts, category filtering and owner-only edits', async () => {
  await ServiceCategory.create({
    value: 'tent-hire',
    label: 'Tent hire',
    isActive: true,
  });
  const created = await auth(
    request(app).post(endpoint + '/service-listings'),
  ).send(advertisedService);
  expect(created.status).toBe(200);
  const listingId = created.body.data._id;
  expect(
    (await request(app).get(endpoint + '/service-listings')).body.data.items,
  ).toEqual([]);
  expect(
    (await auth(request(app).get(endpoint + '/my-service-listings'))).body.data
      .items,
  ).toHaveLength(1);
  expect(await MarketApplication.countDocuments()).toBe(0);
  expect(await MarketProfile.countDocuments()).toBe(0);
  await Vendor.updateOne(
    { _id: stranger },
    { $set: { operatorType: 'services' } },
  );
  expect(
    (
      await auth(
        request(app).put(endpoint + '/service-listings/' + listingId),
        stranger,
      ).send(advertisedService)
    ).status,
  ).toBe(404);
  expect(
    (
      await auth(
        request(app).post(endpoint + '/service-listings'),
        organiser,
      ).send(advertisedService)
    ).status,
  ).toBe(403);
  expect(
    (
      await request(app)
        .post(endpoint + '/service-listings')
        .send(advertisedService)
    ).status,
  ).toBe(401);
  const published = await auth(
    request(app).put(endpoint + '/service-listings/' + listingId),
  ).send({ ...advertisedService, status: 'published' });
  expect(published.status).toBe(200);
  const publicList = await request(app)
    .get(endpoint + '/service-listings')
    .query({ category: 'tent-hire' });
  expect(publicList.body.data.items[0]).toMatchObject({
    name: 'Marquee rental',
    pricing: advertisedService.pricing,
    photos: advertisedService.photos,
  });
  expect(
    (
      await request(app)
        .get(endpoint + '/service-listings')
        .query({ category: 'catering' })
    ).body.data.items,
  ).toEqual([]);
  expect(
    (
      await auth(
        request(app).put(endpoint + '/service-listings/' + listingId),
      ).send(advertisedService)
    ).status,
  ).toBe(200);
  expect(
    (await request(app).get(endpoint + '/service-listings')).body.data.items,
  ).toEqual([]);
});
it('rejects invalid service categories, missing commercial details and unsafe photo URLs', async () => {
  await ServiceCategory.create({
    value: 'tent-hire',
    label: 'Tent hire',
    isActive: true,
  });
  for (const override of [
    { category: 'missing' },
    { pricing: '' },
    { photos: ['javascript:alert(1)'] },
    { contactEmail: 'invalid' },
    { opportunityId: String(organiser) },
  ]) {
    expect(
      (
        await auth(request(app).post(endpoint + '/service-listings')).send({
          ...advertisedService,
          ...override,
        })
      ).status,
    ).toBe(400);
  }
});

it('lets buyers use private profiles, certificates and applications without granting business management', async () => {
  const buyer = new mongoose.Types.ObjectId();
  const otherBuyer = new mongoose.Types.ObjectId();
  await Buyer.collection.insertMany([
    { _id: buyer, email: 'applicant@example.com' },
    { _id: otherBuyer, email: 'other@example.com' },
  ]);
  const existingAuth = jest.mocked(TicketsAuthService.verifyAndResolveSession).getMockImplementation()!;
  jest.mocked(TicketsAuthService.verifyAndResolveSession).mockImplementation(async (token: string) => {
    if ([String(buyer), String(otherBuyer)].includes(token))
      return { userType: 'buyer', buyerId: token } as any;
    return existingAuth(token);
  });
  const marketId = await createOpportunity();
  const profileId = await createProfile(buyer);
  const certificate = await upload(profileId, '2099-11-19', buyer);
  expect(certificate.status).toBe(200);
  expect((await auth(request(app).get(endpoint + '/profiles'), buyer)).body.data.items[0]._id).toBe(profileId);
  expect((await apply(marketId, profileId, '2099-11-18', otherBuyer)).status).toBe(404);
  const submitted = await apply(marketId, profileId, '2099-11-18', buyer);
  expect(submitted.status).toBe(200);
  expect((await auth(request(app).get(endpoint + '/applications'), buyer)).body.data.items).toHaveLength(1);
  expect((await auth(request(app).get(endpoint + '/applications'), otherBuyer)).body.data.items).toHaveLength(0);
  expect((await auth(request(app).get(endpoint + '/my-service-listings'), buyer)).status).toBe(403);
  expect((await auth(request(app).get(endpoint + '/manage/opportunities'), buyer)).status).toBe(403);
  const reviewed = await auth(request(app).patch(endpoint + '/manage/applications/' + submitted.body.data._id), organiser).send({ status: 'approved' });
  expect(reviewed.status).toBe(200);
  expect(await Notification.findOne({ recipientType: 'buyer', recipientId: String(buyer), type: 'market_application' })).not.toBeNull();
});

it('stores and exposes included tickets and rejects invalid quantities', async () => {
  for (const ticketsIncluded of [-1, 1.5, null]) {
    const res = await auth(request(app).post(endpoint + '/manage/opportunities'), organiser)
      .send({ ...opportunity, stallTypes: [{ name: 'Stall', price: 75, spaces: 1, ticketsIncluded }] });
    expect(res.status).toBe(400);
  }
  const marketId = await createOpportunity({ stallTypes: [
    { name: 'Free tickets', price: 75, spaces: 1, ticketsIncluded: 0 },
    { name: 'Two tickets', price: 150, spaces: 2, ticketsIncluded: 2 },
  ] });
  const detail = await request(app).get(endpoint + '/opportunities/' + marketId);
  expect(detail.body.data.stallTypes).toEqual([
    expect.objectContaining({ name: 'Free tickets', price: 75, ticketsIncluded: 0 }),
    expect.objectContaining({ name: 'Two tickets', price: 150, ticketsIncluded: 2 }),
  ]);
});

it('tracks approval capacity separately per stall type and date without reserving pending applications', async () => {
  const marketId = await createOpportunity({ stallTypes: [
    { name: 'Food Stall', price: 250, spaces: 1, ticketsIncluded: 0 },
    { name: 'Clothing Stall', price: 75, spaces: 2, ticketsIncluded: 0 },
  ] });
  const profiles = await Promise.all([createProfile(), createProfile(provider, { businessName: 'Second' }), createProfile(provider, { businessName: 'Third' })]);
  const food = await apply(marketId, profiles[0]!, '2099-11-18', provider, { stallType: 'Food Stall' });
  const food2 = await apply(marketId, profiles[1]!, '2099-11-18', provider, { stallType: 'Food Stall' });
  const clothing = await apply(marketId, profiles[2]!, '2099-11-18', provider, { stallType: 'Clothing Stall' });
  expect([food.status, food2.status, clothing.status]).toEqual([200, 200, 200]);
  expect(food.body.data.terms.stallFee).toBe(250);
  expect(clothing.body.data.terms.stallFee).toBe(75);
  let detail = await request(app).get(endpoint + '/opportunities/' + marketId);
  expect(detail.body.data.approvedByType).toEqual([]);
  const decide = (a: any) => auth(request(app).patch(endpoint + '/manage/applications/' + a.body.data._id), organiser).send({ status: 'approved' });
  const concurrent = await Promise.all([decide(food), decide(food2), decide(clothing)]);
  expect(concurrent.slice(0, 2).map((r) => r.status).sort()).toEqual([200, 409]);
  expect(concurrent[2]!.status).toBe(200);
  detail = await request(app).get(endpoint + '/opportunities/' + marketId);
  expect(detail.body.data.approvedByType).toEqual(expect.arrayContaining([
    { scope: '2099-11-18', type: 'Food Stall', count: 1 },
    { scope: '2099-11-18', type: 'Clothing Stall', count: 1 },
  ]));
  expect((await apply(marketId, profiles[0]!, '2099-11-25', provider, { stallType: 'Food Stall' })).status).toBe(200);
  expect((await apply(marketId, profiles[0]!, '2099-11-25', provider, { stallType: 'Unknown' })).status).toBe(400);
});

it('retains private payment proof on an approved application for its applicant and organiser', async () => {
  const outsider = new mongoose.Types.ObjectId();
  const marketId = await createOpportunity();
  const profileId = await createProfile();
  const applicationId = (await apply(marketId, profileId)).body.data._id;
  const proof = { name: 'receipt.pdf', mime: 'application/pdf', file: Buffer.from('%PDF-1.7 receipt').toString('base64') };
  const post = (who = provider, body = proof) => auth(request(app).post(endpoint + '/applications/' + applicationId + '/payment-proof'), who).send(body);
  expect((await post()).status).toBe(409);
  expect((await auth(request(app).patch(endpoint + '/manage/applications/' + applicationId), organiser).send({ status: 'approved' })).status).toBe(200);
  expect((await post(outsider)).status).toBe(409);
  expect((await post(provider, { ...proof, file: Buffer.from('fake').toString('base64') })).status).toBe(400);
  expect((await post()).status).toBe(200);
  const list = await auth(request(app).get(endpoint + '/applications'));
  expect(list.body.data.items[0].paymentProof.name).toBe('receipt.pdf');
  expect(list.body.data.items[0].paymentProof.file).toBeUndefined();
  const get = (who: mongoose.Types.ObjectId) => auth(request(app).get(endpoint + '/applications/' + applicationId + '/payment-proof'), who);
  expect((await get(outsider)).status).toBe(404);
  expect((await get(provider)).status).toBe(200);
  expect((await get(organiser)).status).toBe(200);
  expect((await auth(request(app).patch(endpoint + '/manage/applications/' + applicationId), organiser).send({ paymentStatus: 'paid' })).status).toBe(200);
  expect((await post()).status).toBe(409);
  expect((await get(organiser)).status).toBe(200);
});

it('exposes current payment details only to approved applicants and the organiser', async () => {
  const marketId = await createOpportunity({ paymentDetails: 'Bank account 123' });
  const profileId = await createProfile();
  const submitted = await apply(marketId, profileId);
  expect(submitted.status).toBe(200);
  const applicationId = submitted.body.data._id;
  const mine = async () => (await auth(request(app).get(endpoint + '/applications'))).body.data.items[0];
  expect((await request(app).get(endpoint + '/opportunities')).body.data.items[0].paymentDetails).toBeUndefined();
  expect((await request(app).get(endpoint + '/opportunities/' + marketId)).body.data.paymentDetails).toBeUndefined();
  expect((await mine()).opportunityId.paymentDetails).toBeUndefined();
  expect((await auth(request(app).get(endpoint + '/applications'), stranger)).body.data.items).toHaveLength(0);
  expect((await auth(request(app).get(endpoint + '/manage/opportunities'), organiser)).body.data.items[0].paymentDetails).toBe('Bank account 123');
  await MarketApplication.updateOne({ _id: applicationId }, { status: 'declined' });
  expect((await mine()).opportunityId.paymentDetails).toBeUndefined();
  await MarketApplication.updateOne({ _id: applicationId }, { status: 'approved' });
  expect((await mine()).opportunityId.paymentDetails).toBe('Bank account 123');
  const updated = await auth(request(app).put(endpoint + '/manage/opportunities/' + marketId), organiser).send({ ...opportunity, paymentDetails: 'Mobile money 456' });
  expect(updated.status).toBe(200);
  expect((await mine()).opportunityId.paymentDetails).toBe('Mobile money 456');
});

it('allows only the owner to remove contact details from a closed opportunity', async () => {
  const marketId = await createOpportunity();
  await MarketOpportunity.updateOne({ _id: marketId }, { status: 'closed', contactName: 'Jane', contactPhone: '123', contactEmail: 'jane@example.com', applicationDeadline: new Date('2000-01-01') });
  const url = endpoint + '/manage/opportunities/' + marketId + '/contact';
  expect((await auth(request(app).patch(url), provider).send({ contactName: '', contactPhone: '', contactEmail: '' })).status).toBe(403);
  expect((await auth(request(app).patch(url), organiser).send({ contactName: '', contactPhone: '', contactEmail: '', name: 'Changed' })).status).toBe(400);
  expect((await auth(request(app).patch(url), organiser).send({ contactName: '', contactPhone: '', contactEmail: '' })).status).toBe(200);
  const saved = await MarketOpportunity.findById(marketId);
  expect(saved!.contactName).toBe('');
  expect(saved!.contactPhone).toBe('');
  expect(saved!.contactEmail).toBe('');
  expect(saved!.status).toBe('closed');
});

it('allows only the owner or an admin to delete while retaining applications and payment records', async () => {
  const marketId = await createOpportunity();
  const profileId = await createProfile();
  const submitted = await apply(marketId, profileId);
  expect(submitted.status).toBe(200);
  const applicationId = submitted.body.data._id;
  await MarketApplication.updateOne({ _id: applicationId }, { $set: { paymentStatus: 'paid' } });
  const url = endpoint + '/manage/opportunities/' + marketId;
  expect((await auth(request(app).delete(url), provider)).status).toBe(403);
  expect((await auth(request(app).delete(url), organiser)).status).toBe(200);
  expect((await MarketOpportunity.findById(marketId))?.status).toBe('deleted');
  expect((await MarketApplication.findById(applicationId))?.paymentStatus).toBe('paid');
  expect((await apply(marketId, profileId, '2099-11-25')).status).toBe(409);
  expect((await auth(request(app).get(endpoint + '/opportunities/' + marketId))).status).toBe(404);
  expect((await auth(request(app).get(url + '/applications'), organiser)).body.data.items).toHaveLength(1);
  expect((await auth(request(app).patch(url + '/status'), organiser).send({ status: 'published' })).status).toBe(409);
  const otherId = await createOpportunity();
  expect((await auth(request(app).delete(endpoint + '/manage/opportunities/' + otherId), stranger)).status).toBe(200);
});
