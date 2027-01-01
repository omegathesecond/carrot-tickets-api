import { activate } from './activation';
import Joi from 'joi';
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import type { Partner } from '@models/partnerSite.model';
import { Vendor } from '@models/vendor.model';
import { HttpError } from '@utils/httpError.util';
import { catalogue, checkSelection } from './catalogue';
import { hosting, platformHost, platformSlug, proveDomain } from './domains';
import { Save, parse, slugRule, hostRule } from './validation';

function editor(site: Partner | null) {
  const { host, buyer, prefix, target } = hosting();
  return {
    host,
    target,
    buyer,
    prefix,
    site: site && {
      slug: site.slug,
      draft: site.draft,
      live: site.live,
      eventClicks: site.eventClicks,
      revision: site.revision,
      publishedAt: site.publishedAt,
      publishedRevision: site.publishedRevision,
      domain: site.domain || '',
      challenge: site.challenge,
      verified: !!site.verifiedHost,
      views: site.views,
      clicks: site.clicks,
      subdomain: platformHost(site.slug),
    },
  };
}
const ownerKey = (vendorId: string) => ({ _id: new Types.ObjectId(vendorId) });
const projection = { partnerSite: 1 };
async function readSite(
  vendorId: string,
  revision?: number,
): Promise<Partner | null> {
  const row = await Vendor.collection.findOne(
    {
      ...ownerKey(vendorId),
      ...(revision === undefined ? {} : { 'partnerSite.revision': revision }),
    },
    { projection },
  );
  return row?.partnerSite ? { ...row.partnerSite, vendorId: row._id } : null;
}
// Only update the fields being edited. A draft save cannot undo concurrent
// counters, change the owner's profile or expose the draft in a public lookup.
async function writeSite(
  vendorId: string,
  revision: number,
  fields: Partial<Omit<Partner, 'vendorId'>>,
  remove: (keyof Partner)[] = [],
) {
  const changes = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => ['partnerSite.' + key, value]),
  );
  const unset = Object.fromEntries(
    remove.map((key) => ['partnerSite.' + key, 1]),
  );
  const row = await Vendor.collection.findOneAndUpdate(
    {
      ...ownerKey(vendorId),
      ...(revision
        ? { 'partnerSite.revision': revision }
        : { partnerSite: { $exists: false } }),
    },
    {
      $set: changes,
      $inc: { 'partnerSite.revision': 1 },
      ...(remove.length ? { $unset: unset } : {}),
    },
    { projection, returnDocument: 'after', includeResultMetadata: false },
  );
  if (!row?.partnerSite) throw conflict();
  return editor({ ...row.partnerSite, vendorId: row._id });
}
export async function workspace(vendorId: string) {
  const [site, events] = await Promise.all([readSite(vendorId), catalogue()]);
  return { ...editor(site), events };
}
const conflict = () =>
  new HttpError(
    409,
    'This site changed in another window. Reload before editing.',
  );
async function current(vendorId: string, revision: number) {
  const site = await readSite(vendorId, revision);
  if (!site) throw conflict();
  return site;
}
export async function save(vendorId: string, input: Save) {
  const { slug, revision, draft, domain } = input;
  hosting();
  await checkSelection(draft);
  const old = revision ? await current(vendorId, revision) : null;
  if (old && old.slug !== slug)
    throw new HttpError(400, 'A reserved subdomain cannot be renamed.');
  const changeDomain = (old?.domain || '') !== domain;
  const fields =
    changeDomain && domain
      ? { domain, challenge: 'carrot-' + randomUUID() }
      : {};
  if (!old)
    return writeSite(vendorId, 0, {
      slug,
      draft,
      views: 0,
      clicks: 0,
      ...fields,
    });
  return writeSite(
    vendorId,
    revision,
    { draft, ...fields },
    !changeDomain
      ? []
      : domain
        ? ['verifiedHost']
        : ['domain', 'challenge', 'verifiedHost'],
  );
}
export type Operation = 'publish' | 'pause' | 'verify';
export async function change(
  vendorId: string,
  revision: number,
  action: Operation,
) {
  const site = await current(vendorId, revision);
  hosting();
  if (action === 'publish') {
    if (!(await eligible(site.vendorId)))
      throw new HttpError(403, 'Your account cannot publish a site.');
    await checkSelection(site.draft, true);
    return writeSite(vendorId, revision, {
      live: site.draft,
      publishedAt: new Date(),
      publishedRevision: revision + 1,
    });
  }
  if (action === 'pause')
    return writeSite(vendorId, revision, {}, [
      'live',
      'publishedAt',
      'publishedRevision',
    ]);
  if (!site.domain || !site.challenge)
    throw new HttpError(400, 'Save the domain before verifying it.');
  await proveDomain(site.domain, site.challenge);
  return writeSite(vendorId, revision, {
    verifiedHost: site.domain,
    ...(site.publishedRevision === revision
      ? { publishedRevision: revision + 1 }
      : {}),
  });
}
export async function availability(input: unknown) {
  const slug = parse<string>(slugRule, input);
  return {
    slug,
    available: !(await Vendor.exists({ 'partnerSite.slug': slug })),
  };
}
const eligibleOwner = {
  isActive: true,
  'apps.tickets.enabled': true,
  verificationStatus: { $nin: ['suspended', 'rejected'] },
};
async function eligible(vendorId: Partner['vendorId']) {
  return Vendor.exists({ _id: vendorId, ...eligibleOwner });
}
export async function connect(
  vendorId: string,
  revision: number,
  kind: unknown,
) {
  const site = await current(vendorId, revision);
  if (!site.live || !(await eligible(site.vendorId)))
    throw new HttpError(
      409,
      'Publish an active site before connecting a domain.',
    );
  if (kind === 'platform') return activate(site.slug);
  if (
    kind !== 'custom' ||
    !site.challenge ||
    !site.domain ||
    site.domain !== site.verifiedHost
  )
    throw new HttpError(400, 'Verify the saved domain first.');
  return activate(site.slug, { host: site.domain, challenge: site.challenge });
}
export async function storefront(input: unknown, click?: string) {
  const { host, buyer } = hosting();
  const address = parse<{ host: string; slug?: string }>(
    Joi.object({ host: hostRule, slug: slugRule.optional() }),
    input,
  );
  const slug =
    address.host === host
      ? parse<string>(slugRule, address.slug)
      : platformSlug(address.host);
  if (address.host !== host && address.slug)
    throw new HttpError(400, 'A domain cannot override its site.');
  const lookup =
    slug !== null
      ? { 'partnerSite.slug': parse<string>(slugRule, slug) }
      : { 'partnerSite.verifiedHost': address.host };
  const row = await Vendor.collection.findOne(
    { ...eligibleOwner, ...lookup, 'partnerSite.live': { $exists: true } },
    {
      projection: {
        'partnerSite.live': 1,
        'partnerSite.slug': 1,
        'partnerSite.revision': 1,
      },
    },
  );
  const missing = new HttpError(404, 'This site is unavailable.');
  const site = row?.partnerSite as
    Pick<Partner, 'live' | 'slug' | 'revision'> | undefined;
  if (!row || !site?.live) throw missing;
  const events = (await catalogue(site.live.eventIds)).filter(
    (e) => !site.live!.hideSoldOut || !e.soldOut,
  );
  if (click && !events.some((e) => e.id === click)) throw missing;
  // Aggregate telemetry is independent of the ability to reach a ticket.
  await Vendor.collection
    .updateOne(
      { _id: row._id, 'partnerSite.revision': site.revision },
      {
        $inc: click
          ? { 'partnerSite.clicks': 1, ['partnerSite.eventClicks.' + click]: 1 }
          : { 'partnerSite.views': 1 },
      },
    )
    .catch((error) => console.error('Partner counters failed', error));
  if (click)
    return {
      url:
        'https://' +
        buyer +
        '/event/' +
        click +
        '?utm_source=' +
        site.slug +
        '&utm_medium=partner',
    };
  const ids = new Set(events.map((e) => e.id));
  const { eventIds, translations, ...brand } = site.live;
  return {
    design: {
      ...brand,
      eventIds: events.map((e) => e.id),
      translations: translations.map((t) => ({
        ...t,
        notes: t.notes.filter((n) => ids.has(n.eventId)),
      })),
    },
    events,
    slug: site.slug,
  };
}
