import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { templates } from '@models/partnerSite.model';
import { Vendor } from '@models/vendor.model';
import { Event } from '@models/event.model';
import { parse, saveRule, Save } from './validation';
import {
  connect,
  availability,
  change,
  save,
  storefront,
  workspace,
} from './site.service';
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
const address = { host: 'carrot-partners-dev.pages.dev', slug: 'sunrise' };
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
  await Vendor.init();
  await Vendor.collection.insertOne({
    _id: new Types.ObjectId(rival),
    slug: 'rival-org',
    isActive: true,
    apps: { tickets: { enabled: true } },
  } as any);
  await Vendor.collection.insertOne({
    _id: vendor,
    slug: 'owner-org',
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
  await Vendor.collection.updateMany({}, { $unset: { partnerSite: 1 } });
  await Event.collection.updateOne(
    { _id: id },
    { $set: { status: 'published' } },
  );
});
test.each([
  { slug: 'api' },
  ...[
    { sections: [] },
    { sections: ['hero'] },
    { sections: ['events', 'events'] },
    { font: 'url(evil)' },
    { instagram: 'https://example.org' },
    { email: 'hello' },
    { whatsapp: '+26812345678' },
    { template: 'unknown' },
    { showPrices: 'false' },
    {
      translations: [
        { ...design.translations[0], faq: [{ question: '', answer: 'a' }] },
      ],
    },
  ].map((extra) => ({ draft: { ...design, ...extra } })),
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
test.each(templates)('accepts %s and ordered blocks', (template) => {
  const draft = {
    ...design,
    template,
    sections: ['events', 'hero'],
    instagram: 'carrot.team',
    whatsapp: '26870000000',
    font: 'mono',
    showSearch: true,
  };
  expect(validate({ ...input, draft }).draft).toEqual(draft);
});
test('only the owner of a published site may provision a reserved name', async () => {
  expect((await availability('sunrise')).available).toBe(true);
  await save(owner, validate(input));
  expect((await availability('sunrise')).available).toBe(false);
  await expect(connect(owner, 1, 'platform')).rejects.toMatchObject({
    statusCode: 409,
  });
  await change(owner, 1, 'publish');
  await expect(connect(rival, 2, 'platform')).rejects.toMatchObject({
    statusCode: 409,
  });
  await expect(connect(owner, 2, 'custom')).rejects.toMatchObject({
    statusCode: 400,
  });
  await expect(connect(owner, 2, 'platform')).rejects.toMatchObject({
    statusCode: 503,
  });
});
test('available prices, owner-only click stats and dynamic sold-out filtering', async () => {
  const tiers = [
    { price: 5, available: 0 },
    { price: 35, available: 1 },
  ];
  await Event.collection.updateOne(
    { _id: id },
    { $set: { ticketTypes: tiers } },
  );
  await save(
    owner,
    validate({ ...input, draft: { ...design, hideSoldOut: true } }),
  );
  await change(owner, 1, 'publish');
  const live = await storefront(address);
  expect(live).toMatchObject({ events: [{ minimum: 35 }] });
  expect(live).not.toHaveProperty('eventClicks');
  await storefront(address, String(id));
  expect((await workspace(owner)).site?.eventClicks).toMatchObject({
    [String(id)]: 1,
  });
  await Event.collection.updateOne(
    { _id: id },
    { $set: { ticketTypes: tiers.slice(0, 1) } },
  );
  expect(await storefront(address)).toMatchObject({ events: [] });
  await expect(storefront(address, String(id))).rejects.toMatchObject({
    statusCode: 404,
  });
  await expect(change(owner, 2, 'publish')).rejects.toMatchObject({
    statusCode: 400,
  });
});

test('production shares and branded hosts resolve the same site and only send tickets to the live buyer site', async () => {
  const env = { ...process.env };
  try {
    Object.assign(process.env, {
      PARTNER_HOST: 'partners.carrottickets.com',
      PARTNER_BUYER_HOST: 'carrottickets.com',
      PARTNER_SUBDOMAIN_PREFIX: 'p-',
    });
    await save(owner, validate(input));
    await Event.collection.updateOne(
      { _id: id },
      { $set: { ticketTypes: [] } },
    );
    const result = await change(owner, 1, 'publish');
    expect(result).toMatchObject({
      host: 'partners.carrottickets.com',
      target: 'carrot-partners.pages.dev',
      site: { subdomain: 'p-sunrise.carrottickets.com' },
    });
    expect(
      await storefront({ host: result.host, slug: input.slug }),
    ).toMatchObject({ slug: input.slug });
    expect(
      await storefront({ host: result.site!.subdomain }, String(id)),
    ).toEqual({
      url:
        'https://carrottickets.com/event/' +
        id +
        '?utm_source=sunrise&utm_medium=partner',
    });
    await expect(
      storefront({ host: 'dev-p-sunrise.carrottickets.com' }),
    ).rejects.toMatchObject({ statusCode: 404 });
  } finally {
    Object.assign(process.env, env);
  }
});

test('site settings stay private on vendor reads, and a second first-save cannot replace them', async () => {
  await save(owner, validate({ ...input, domain: 'tickets.sunrise.co.za' }));
  expect((await workspace(owner)).site!.challenge).toBeTruthy();
  expect(await Vendor.findById(owner).lean()).not.toHaveProperty('partnerSite');
  expect(
    await Vendor.findById(owner).select('-password').lean(),
  ).not.toHaveProperty('partnerSite');
  expect(
    (await Vendor.findById(owner).select('+partnerSite'))!.toJSON(),
  ).not.toHaveProperty('partnerSite');
  await expect(
    save(owner, validate({ ...input, slug: 'another' })),
  ).rejects.toMatchObject({ statusCode: 409 });
  expect((await workspace(owner)).site?.slug).toBe('sunrise');
  await change(owner, 1, 'publish');
  await Vendor.collection.updateOne(
    { _id: vendor },
    { $set: { isActive: false } },
  );
  await expect(storefront(address)).rejects.toMatchObject({ statusCode: 404 });
  await Vendor.collection.updateOne(
    { _id: vendor },
    { $set: { isActive: true } },
  );
});
