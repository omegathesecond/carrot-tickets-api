import { resolveTxt, resolveCname } from 'node:dns/promises';
import { HttpError } from '@utils/httpError.util';

export function hosting() {
  const host = process.env.PARTNER_HOST;
  const prefix = process.env.PARTNER_SUBDOMAIN_PREFIX;
  const buyer = process.env.PARTNER_BUYER_HOST;
  if (!host || !prefix || !buyer)
    throw new HttpError(503, 'Partner hosting is not configured.');
  const production = host === 'partners.carrottickets.com';
  const project = production ? 'carrot-partners' : 'carrot-partners-dev';
  const target = project + '.pages.dev';
  const branch = production ? 'main' : 'dev';
  if (
    (production && (prefix !== 'p-' || buyer !== 'carrottickets.com')) ||
    (!production &&
      (host !== target ||
        prefix !== 'dev-p-' ||
        buyer !== 'dev.carrottickets.com'))
  )
    throw new HttpError(503, 'Unexpected partner hosting environment.');
  return { host, prefix, buyer, project, target, branch };
}
export function platformHost(slug: string) {
  return hosting().prefix + slug + '.carrottickets.com';
}
export function platformSlug(host: string) {
  const { prefix } = hosting();
  return host.startsWith(prefix) && host.endsWith('.carrottickets.com')
    ? host.slice(prefix.length, -'.carrottickets.com'.length)
    : null;
}
export async function proveDomain(domain: string, challenge: string) {
  const expected = hosting().target;
  try {
    const records = await resolveTxt('_carrot.' + domain);
    if (!records.some((parts) => parts.join('') === challenge))
      throw new HttpError(422, 'The TXT verification code does not match.');
    const targets = await resolveCname(domain);
    if (!targets.some((target) => target.toLowerCase() === expected))
      throw new HttpError(422, 'Point the CNAME to ' + expected + '.');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(
      422,
      'Could not confirm both DNS records. Check the TXT and CNAME, allow time for DNS, then retry.',
    );
  }
}
