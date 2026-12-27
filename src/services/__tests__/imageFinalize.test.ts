import { finalizeImage } from '../imageFinalize.service';
import { updatesR2 } from '@utils/updatesR2';
import { createImageRenditions } from '../imageRenditions.service';

jest.mock('@utils/updatesR2', () => ({ updatesR2: { getObjectBuffer: jest.fn() } }));
jest.mock('../imageRenditions.service', () => {
  const real = jest.requireActual('../imageRenditions.service');
  return { ...real, createImageRenditions: jest.fn() };
});
const asset = { key: 'k', url: 'https://example.test/high', width: 800, height: 600, contentType: 'image/webp', bytes: 42 };
const result = { original: asset, high: asset, display: asset, thumbnail: asset };
const get = updatesR2.getObjectBuffer as jest.Mock;
const render = createImageRenditions as jest.Mock;

function fixture() {
  const media: any = { rawKey: 'raw', status: 'processing' };
  const model = {
    findById: jest.fn(async () => ({ media })),
    findOneAndUpdate: jest.fn(async (_query, change) => {
      if (media.status === 'ready' || (media.imageClaimExpiresAt && media.imageClaimExpiresAt > new Date())) return null;
      Object.assign(media, Object.fromEntries(Object.entries(change.$set).map(([k, v]) => [k.split('.').pop(), v])));
      return { media };
    }),
    updateOne: jest.fn(async (query, change) => {
      if (media.imageClaimToken !== query['media.imageClaimToken'] || media.rawKey !== query['media.rawKey']) return { modifiedCount: 0 };
      for (const [k, v] of Object.entries(change.$set)) media[k.split('.').pop()!] = v;
      for (const k of Object.keys(change.$unset)) delete media[k.split('.').pop()!];
      return { modifiedCount: 1 };
    }),
  };
  return { model, media };
}
beforeEach(() => { jest.clearAllMocks(); get.mockResolvedValue(Buffer.from('original')); render.mockResolvedValue(result); });

test('concurrent attempts do not read or render twice and ready retry is idempotent', async () => {
  const { model, media } = fixture();
  let release!: () => void;
  get.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(Buffer.from('original')); }));
  const first = finalizeImage(model, 'id', 'media', 'raw');
  await new Promise(resolve => setImmediate(resolve));
  await expect(finalizeImage(model, 'id', 'media', 'raw')).rejects.toMatchObject({ statusCode: 503 });
  release(); await first;
  await finalizeImage(model, 'id', 'media', 'raw');
  expect(render).toHaveBeenCalledTimes(1);
  expect(media).toMatchObject({ status: 'ready', image: { high: asset } });
});

test('failure is retryable and expired claim can be recovered', async () => {
  const { model, media } = fixture();
  render.mockRejectedValueOnce(new Error('storage failed'));
  await expect(finalizeImage(model, 'id', 'media', 'raw')).rejects.toThrow('storage failed');
  expect(media.status).toBe('failed');
  media.imageClaimToken = 'crashed'; media.imageClaimExpiresAt = new Date(0);
  await finalizeImage(model, 'id', 'media', 'raw');
  expect(media.status).toBe('ready');
});

test('a stale worker cannot mark a replacement claim failed or ready', async () => {
  const { model, media } = fixture();
  render.mockImplementationOnce(async () => { media.imageClaimToken = 'new-owner'; return result; });
  await expect(finalizeImage(model, 'id', 'media', 'raw')).rejects.toMatchObject({ statusCode: 503 });
  expect(media).toMatchObject({ status: 'processing', imageClaimToken: 'new-owner' });
});

test('shared media schema retains assets, crop and claim metadata', () => {
  const { Story } = require('@models/story.model');
  const story = new Story({ authorType: 'buyer', authorId: '507f1f77bcf86cd799439011', kind: 'image', expiresAt: new Date(), media: { rawKey: 'raw', status: 'ready', imageClaimToken: 'token', imageClaimExpiresAt: new Date(0), crop: { left: 1, top: 2, width: 3, height: 4 }, image: { url: asset.url, width: 800, height: 600, ...result } } });
  expect(story.toObject().media).toMatchObject({ imageClaimToken: 'token', crop: { left: 1, top: 2, width: 3, height: 4 }, image: { original: asset, display: asset, thumbnail: asset } });
});
