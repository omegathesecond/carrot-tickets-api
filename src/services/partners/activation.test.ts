import { activate } from './activation';
import { proveDomain } from './domains';
jest.mock('./domains', () => ({
  ...jest.requireActual('./domains'),
  proveDomain: jest.fn(),
}));
const name = 'dev-p-example.carrottickets.com',
  subdomain = 'carrot-partners-dev.pages.dev';
const config = { production_branch: 'dev', subdomain, domains: [] };
const fetchMock = jest.spyOn(global, 'fetch');
const respond = (...results: unknown[]) =>
  results.forEach((result) =>
    fetchMock.mockResolvedValueOnce(Response.json({ success: true, result })),
  );
const absent = () =>
  fetchMock.mockResolvedValueOnce(
    Response.json(
      { success: false, errors: [{ code: 8000021 }] },
      { status: 404 },
    ),
  );
beforeEach(() => {
  Object.assign(process.env, {
    PARTNER_HOST: subdomain,
    PARTNER_BUYER_HOST: 'dev.carrottickets.com',
    PARTNER_SUBDOMAIN_PREFIX: 'dev-p-',
    PARTNER_HOSTING_TOKEN: 'test-only',
  });
  fetchMock.mockReset().mockRejectedValue(Error('unexpected call'));
});
afterAll(() => fetchMock.mockRestore());
test('creates only the matching dev host and reports pending HTTPS', async () => {
  respond(config, []);
  absent();
  respond({ name }, { name }, { name, status: 'pending' });
  expect(await activate('example')).toEqual({ name, active: false });
  expect(
    fetchMock.mock.calls
      .filter((c) => c[1]?.method === 'POST')
      .map((c) => JSON.parse(String(c[1]?.body))),
  ).toEqual([
    { name },
    { name, content: subdomain, type: 'CNAME', proxied: true, ttl: 1 },
  ]);
});
test('rechecks the existing address without a write', async () => {
  respond(
    { ...config, domains: [name] },
    [{ type: 'CNAME', proxied: true, content: subdomain }],
    { name, status: 'active' },
  );
  expect(await activate('example')).toEqual({ name, active: true });
  expect(fetchMock.mock.calls.every((c) => c[1]?.method === 'GET')).toBe(true);
});
test('does not replace other DNS records or accept failed requests', async () => {
  respond(config, [{ type: 'A' }]);
  await expect(activate('example')).rejects.toMatchObject({ statusCode: 409 });
  await expect(activate('example')).rejects.toMatchObject({ statusCode: 502 });
  expect(fetchMock.mock.calls.every((c) => c[1]?.method === 'GET')).toBe(true);
});
test('custom host must pass fresh proof and never triggers DNS changes', async () => {
  const host = 'tickets.example.org';
  respond(config);
  absent();
  respond({ name: host }, { name: host, status: 'active' });
  expect(await activate('example', { host, challenge: 'key' })).toEqual({
    name: host,
    active: true,
  });
  expect(proveDomain).toHaveBeenCalledWith(host, 'key');
  expect(
    fetchMock.mock.calls.every((c) => String(c[0]).includes('/pages/')),
  ).toBe(true);
});

test('pending host omitted by the project summary is not registered twice', async () => {
  respond(config, [{ type: 'CNAME', proxied: true, content: subdomain }], {
    name,
    status: 'pending',
  });
  expect(await activate('example')).toEqual({ name, active: false });
  expect(fetchMock.mock.calls.every((c) => c[1]?.method === 'GET')).toBe(true);
});
test('unexpected lookup failure cannot trigger a create', async () => {
  respond(config, []);
  fetchMock.mockResolvedValueOnce(
    Response.json({ success: false, errors: [{ code: 42 }] }, { status: 404 }),
  );
  await expect(activate('example')).rejects.toMatchObject({ statusCode: 502 });
  expect(fetchMock.mock.calls.every((c) => c[1]?.method === 'GET')).toBe(true);
});

test('production can only provision p- names on the production project', async () => {
  Object.assign(process.env, {
    PARTNER_HOST: 'partners.carrottickets.com',
    PARTNER_BUYER_HOST: 'carrottickets.com',
    PARTNER_SUBDOMAIN_PREFIX: 'p-',
  });
  const prod = 'p-example.carrottickets.com',
    target = 'carrot-partners.pages.dev';
  respond({ subdomain: target, production_branch: 'main' }, []);
  absent();
  respond({ name: prod }, { name: prod }, { name: prod, status: 'pending' });
  expect(await activate('example')).toEqual({ name: prod, active: false });
  expect(
    fetchMock.mock.calls
      .map((c) => String(c[0]))
      .every((url) => !url.includes('partners-dev')),
  ).toBe(true);
  expect(
    fetchMock.mock.calls
      .filter((c) => c[1]?.method === 'POST')
      .map((c) => JSON.parse(String(c[1]?.body))),
  ).toEqual([
    { name: prod },
    { name: prod, content: target, type: 'CNAME', proxied: true, ttl: 1 },
  ]);
});
test('mixed environment is rejected before any provider request', async () => {
  process.env.PARTNER_BUYER_HOST = 'carrottickets.com';
  await expect(activate('example')).rejects.toMatchObject({ statusCode: 503 });
  expect(fetchMock).not.toHaveBeenCalled();
});
