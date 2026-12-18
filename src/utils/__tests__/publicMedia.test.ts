import { publicImage, publicMedia } from '../publicMedia.util';

it('does not disclose original keys, URLs, crops or claim tokens in image responses', () => {
  const image = { url: 'high', width: 10, height: 20, original: { key: 'secret', url: 'original' }, high: { key: 'public-key', url: 'high', width: 10, height: 20 } };
  const result = publicMedia({ rawKey: 'raw-secret', crop: { left: 1 }, imageClaimToken: 'token', status: 'ready', image });
  expect(JSON.stringify(result)).not.toMatch(/secret|original|public-key|token|crop/);
  expect(result.image.high).toMatchObject({ url: 'high', width: 10, height: 20 });
  expect(publicImage(image).url).toBe('high');
});
