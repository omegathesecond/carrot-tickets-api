import { activate } from './activation';
import Joi from 'joi';
import { randomUUID } from 'node:crypto';
import { PartnerSite, Partner } from '@models/partnerSite.model';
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
export async function workspace(vendorId: string) {
  const [site, events] = await Promise.all([
    PartnerSite.findOne({ vendorId }),
    catalogue(),
  ]);
  return { ...editor(site), events };
}
const conflict = () =>
  new HttpError(
    409,
    'This site changed in another window. Reload before editing.',
  );
async function current(vendorId: string, revision: number) {
  const site = await PartnerSite.findOne({ vendorId, revision });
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
  if (!old) {
    return editor(
      await PartnerSite.create({
        vendorId,
        slug,
        draft,
        revision: 1,
        ...fields,
      }),
    );
  }
  const site = await PartnerSite.findOneAndUpdate(
    { vendorId, revision },
    {
      $set: { draft, ...fields },
      $inc: { revision: 1 },
      ...(changeDomain
        ? {
            $unset: domain
              ? { verifiedHost: 1 }
              : { domain: 1, challenge: 1, verifiedHost: 1 },
          }
        : {}),
    },
    { new: true },
  );
  if (!site) throw conflict();
  return editor(site);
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
  }
  if (action === 'verify') {
    if (!site.domain || !site.challenge)
      throw new HttpError(400, 'Save the domain before verifying it.');
    await proveDomain(site.domain, site.challenge);
  }
  const edit =
    action === 'publish'
      ? {
          $set: {
            live: site.draft,
            publishedAt: new Date(),
            publishedRevision: revision + 1,
          },
        }
      : action === 'pause'
        ? { $unset: { live: 1, publishedAt: 1, publishedRevision: 1 } }
        : {
            $set: {
              verifiedHost: site.domain,
              ...(site.publishedRevision === revision
                ? { publishedRevision: revision + 1 }
                : {}),
            },
          };
  const updated = await PartnerSite.findOneAndUpdate(
    { vendorId, revision },
    { ...edit, $inc: { revision: 1 } },
    { new: true },
  );
  if (!updated) throw conflict();
  return editor(updated);
}
export async function availability(input: unknown) {
  const slug = parse<string>(slugRule, input);
  return { slug, available: !(await PartnerSite.exists({ slug })) };
}
async function eligible(vendorId: Partner['vendorId']) {
  return Vendor.exists({
    _id: vendorId,
    isActive: true,
    'apps.tickets.enabled': true,
    verificationStatus: { $nin: ['suspended', 'rejected'] },
  });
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
      ? { slug: parse<string>(slugRule, slug) }
      : { verifiedHost: address.host };
  const site = await PartnerSite.findOne({
    ...lookup,
    live: { $exists: true },
  }).select('live slug vendorId revision');
  const missing = new HttpError(404, 'This site is unavailable.');
  if (!site?.live || !(await eligible(site.vendorId))) throw missing;
  const events = (await catalogue(site.live.eventIds)).filter(
    (e) => !site.live!.hideSoldOut || !e.soldOut,
  );
  if (click && !events.some((e) => e.id === click)) throw missing;
  // Aggregate telemetry is independent of the ability to reach a ticket.
  await PartnerSite.updateOne(
    { _id: site._id, revision: site.revision },
    { $inc: click ? { clicks: 1, ['eventClicks.' + click]: 1 } : { views: 1 } },
  )
    .exec()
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
