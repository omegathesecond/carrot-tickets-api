import { HttpError } from '@utils/httpError.util';
import { hosting, platformHost, proveDomain } from './domains';
import { parse, slugRule, customHost } from './validation';

// These credentials must never be sent to a tenant host or a redirect.
const project = 'carrot-partners-dev';
const target = project + '.pages.dev';
const pages =
  'accounts/9f074c8dd70baaa27e08c1602bdec69a/pages/projects/' + project;
const records = 'zones/671d22108d4d17b21b96128f0f27108e/dns_records';
type Project = {
  subdomain: string;
  production_branch: string;
};
type RecordInfo = { type: string; content: string; proxied: boolean };
type Domain = { name: string; status: string };
async function cloudflare<T>(path: string, payload?: object): Promise<T>;
async function cloudflare<T>(
  path: string,
  payload: undefined,
  lookup: true,
): Promise<T | null>;
async function cloudflare<T>(
  path: string,
  payload?: object,
  lookup = false,
): Promise<T | null> {
  const token = process.env.PARTNER_HOSTING_TOKEN;
  if (!token) throw new HttpError(503, 'Domain activation is not configured.');
  try {
    const response = await fetch(
      'https://api.cloudflare.com/client/v4/' + path,
      {
        method: payload ? 'POST' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: payload ? JSON.stringify(payload) : undefined,
      },
    );
    const body = (await response.json()) as {
      result: T;
      success: boolean;
      errors?: { code: number }[];
    };
    if (
      lookup &&
      response.status === 404 &&
      body.errors?.some((e) => e.code === 8000021)
    )
      return null;
    if (!response.ok || !body.success || !body.result) {
      console.error(
        'Partner hosting provider',
        response.status,
        body.errors?.map((e) => e.code),
      );
      throw Error('Hosting failed');
    }
    return body.result;
  } catch {
    throw new HttpError(
      502,
      'Cloudflare could not confirm this address. Retry activation in Domains.',
    );
  }
}
export async function activate(
  slug: string,
  custom?: { host: string; challenge: string },
) {
  const { host, prefix } = hosting();
  if (host !== target || prefix !== 'dev-p-')
    throw new HttpError(503, 'Unexpected hosting environment.');
  const name = custom
    ? parse<string>(customHost, custom.host)
    : platformHost(parse<string>(slugRule, slug));
  if (custom) await proveDomain(name, custom.challenge);
  const config = await cloudflare<Project>(pages);
  if (config.subdomain !== target || config.production_branch !== 'dev')
    throw new HttpError(503, 'Unexpected hosting project.');
  // Never change existing records, even when activation partially succeeded.
  const existing = custom
    ? []
    : await cloudflare<RecordInfo[]>(
        records + '?name=' + encodeURIComponent(name),
      );
  if (
    existing.some(
      (r) => r.type !== 'CNAME' || r.content !== target || !r.proxied,
    )
  )
    throw new HttpError(
      409,
      'This address has conflicting DNS records. Contact Carrot support.',
    );
  // The project summary omits pending custom domains. Only a confirmed
  // not-found from the domain endpoint means a registration is needed.
  const path = pages + '/domains/' + name;
  const registered = await cloudflare<Domain>(path, undefined, true);
  if (!registered) await cloudflare(pages + '/domains', { name });
  if (!custom && !existing.length)
    await cloudflare(records, {
      name,
      type: 'CNAME',
      content: target,
      proxied: true,
      ttl: 1,
    });
  const domain = registered ?? (await cloudflare<Domain>(path));
  if (
    domain.name !== name ||
    !['active', 'pending', 'initializing', 'pending_deployment'].includes(
      domain.status,
    )
  )
    throw new HttpError(
      502,
      'HTTPS activation needs attention. Check DNS or contact Carrot support.',
    );
  return { name, active: domain.status === 'active' };
}
