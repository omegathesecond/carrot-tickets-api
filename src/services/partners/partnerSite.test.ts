import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { PartnerSite } from '@models/partnerSite.model';
import { Vendor } from '@models/vendor.model';
import { Event } from '@models/event.model';
import { parse, saveRule, Save } from './validation';
import { change, save, storefront, workspace } from './site.service';
import { resolveTxt, resolveCname } from 'node:dns/promises';
jest.mock('node:dns/promises', () => ({
  ...jest.requireActual('node:dns/promises'),
  resolveTxt: jest.fn(),
  resolveCname: jest.fn(),
}));
let db: MongoMemoryServer;
const vendor = new Types.ObjectId(),
  owner = String(vendor),
  rival = String(new Types.ObjectId());
const id = new Types.ObjectId(),
  other = new Types.ObjectId();
const address = { host: 'test-partners.pages.dev', slug: 'sunrise' };
const design = {
  brand: 'Sunrise',
  logo: '',
  cover: '',
  accent: '#335588',
  country: 'SZ',
  zone: 'Africa/Mbabane',
  template: 'journal',
  eventIds: [String(id)],
  translations: [
    {
      language: 'en',
      headline: 'Today',
      intro: '',
      notes: [{ eventId: String(id), text: 'Opening night' }],
    },
  ],
};
const input = { slug: 'sunrise', domain: '', revision: 0, draft: design };
const validate = (body: unknown) => parse<Save>(saveRule, body);
beforeAll(async () => {
  Object.assign(process.env, {
    PARTNER_HOST: address.host,
    PARTNER_SUBDOMAIN_PREFIX: 'dev-p-',
    PARTNER_BUYER_HOST: 'dev.carrottickets.com',
  });
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri());
  await PartnerSite.init();
  await Vendor.collection.insertOne({
    _id: vendor,
    isActive: true,
    apps: { tickets: { enabled: true } },
  } as any);
  await Event.collection.insertMany(
    [id, other].map((_id, i) => ({
      _id,
      eventId: String(_id),
      name: 'Concert',
      status: i ? 'draft' : 'published',
      endTime: new Date(Date.now() + 360000),
    })) as any,
  );
});
afterAll(async () => {
  await mongoose.disconnect();
  await db?.stop();
});
beforeEach(async () => {
  await PartnerSite.deleteMany({});
  await Event.collection.updateOne(
    { _id: id },
    { $set: { status: 'published' } },
  );
});
test.each([
  { slug: 'api' },
  { domain: 'dev.carrottickets.com' },
  { vendorId: owner },
  { domain: '127.0.0.1' },
  { draft: { ...design, logo: 'javascript:alert(1)' } },
  { draft: { ...design, eventIds: [String(id), String(id)] } },
  { draft: { ...design, zone: 'Earth/Paris' } },
])('rejects unsafe fields %j', (bad) => {
  expect(() => validate({ ...input, ...bad })).toThrow();
});
test('private drafts, conflict detection, isolated owners and live snapshots', async () => {
  await save(owner, validate(input));
  expect((await workspace(rival)).site).toBeNull();
  await expect(save(rival, validate(input))).rejects.toMatchObject({
    code: 11000,
  });
  await expect(change(rival, 1, 'publish')).rejects.toMatchObject({
    statusCode: 409,
  });
  await expect(storefront(address)).rejects.toMatchObject({ statusCode: 404 });
  await change(owner, 1, 'publish');
  await expect(change(owner, 1, 'pause')).rejects.toMatchObject({
    statusCode: 409,
  });
  await save(
    owner,
    validate({
      ...input,
      revision: 2,
      draft: { ...design, brand: 'Unpublished' },
    }),
  );
  expect(
    await storefront({ host: 'dev-p-sunrise.carrottickets.com' }),
  ).toMatchObject({ design: { brand: 'Sunrise' } });
  await expect(
    storefront({ host: 'random.co.za', slug: 'sunrise' }),
  ).rejects.toMatchObject({ statusCode: 400 });
  expect(await storefront(address, String(id))).toEqual({
    url:
      'https://dev.carrottickets.com/event/' +
      id +
      '?utm_source=sunrise&utm_medium=partner',
  });
  await change(owner, 3, 'pause');
  await expect(storefront(address)).rejects.toMatchObject({ statusCode: 404 });
});
test('only selected public events, no stale notes or links after cancellation', async () => {
  await expect(
    save(
      owner,
      validate({
        ...input,
        draft: { ...design, eventIds: [String(id), String(other)] },
      }),
    ),
  ).rejects.toMatchObject({ statusCode: 409 });
  await save(owner, validate(input));
  await change(owner, 1, 'publish');
  await Event.collection.updateOne(
    { _id: id },
    { $set: { status: 'cancelled' } },
  );
  expect(await storefront(address)).toMatchObject({
    events: [],
    design: { eventIds: [], translations: [{ notes: [] }] },
  });
  await expect(storefront(address, String(id))).rejects.toMatchObject({
    statusCode: 404,
  });
});
test('domain requires proof and is revoked on replacement', async () => {
  const domain = 'tickets.sunrise.co.za';
  const result = await save(owner, validate({ ...input, domain }));
  await change(owner, 1, 'publish');
  (resolveTxt as jest.Mock).mockResolvedValue([['wrong']]);
  await expect(change(owner, 2, 'verify')).rejects.toMatchObject({
    statusCode: 422,
  });
  await expect(storefront({ host: domain })).rejects.toMatchObject({
    statusCode: 404,
  });
  (resolveTxt as jest.Mock).mockResolvedValue([[result.site!.challenge]]);
  (resolveCname as jest.Mock).mockResolvedValue([address.host]);
  await change(owner, 2, 'verify');
  expect(await storefront({ host: domain })).toMatchObject({ slug: 'sunrise' });
  await save(owner, validate({ ...input, revision: 3 }));
  await expect(storefront({ host: domain })).rejects.toMatchObject({
    statusCode: 404,
  });
});
