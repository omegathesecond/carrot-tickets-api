import { updatesR2 } from '@utils/updatesR2';
import { createImageRenditions } from '@services/imageRenditions.service';
import { Update } from '@models/update.model';
import { finalizeUpdate } from '@services/update.service';
import { finalizeMediaOnStory } from '@services/story.service';

jest.mock('@utils/updatesR2', () => ({ updatesR2: { getObjectBuffer: jest.fn() } }));
jest.mock('@services/imageRenditions.service', () => ({ MAX_IMAGE_BYTES: 40 * 1024 * 1024, createImageRenditions: jest.fn() }));
const asset = { key: 'k', url: 'https://example.test/high', width: 800, height: 600, contentType: 'image/webp', bytes: 42 };
const result = { original: asset, high: asset, display: asset, thumbnail: asset };
const get = updatesR2.getObjectBuffer as jest.Mock;
const render = createImageRenditions as jest.Mock;

beforeEach(() => { jest.clearAllMocks(); get.mockResolvedValue(Buffer.from('original')); render.mockResolvedValue(result); });

test('post persists dimensions and all renditions, then retry does not regenerate', async () => {
  const item: any = { rawKey: 'raw', status: 'processing', crop: { left: 0, top: 0, width: 800, height: 600 } };
  const update: any = { kind: 'image', media: [item], save: jest.fn() };
  jest.spyOn(Update, 'findById').mockResolvedValue(update);
  await finalizeUpdate('id'); await finalizeUpdate('id');
  expect(render).toHaveBeenCalledTimes(1);
  expect(render).toHaveBeenCalledWith(Buffer.from('original'), item.crop);
  expect(item.image).toMatchObject({ width: 800, height: 600, original: asset, thumbnail: asset });
  expect(item.status).toBe('ready');
});

test('Story failure is stored and propagated, and a retry can succeed', async () => {
  const story: any = { media: { rawKey: 'raw', status: 'processing' }, save: jest.fn() };
  render.mockRejectedValueOnce(new Error('storage failed'));
  await expect(finalizeMediaOnStory(story, 'image')).rejects.toThrow('storage failed');
  expect(story.media).toMatchObject({ status: 'failed', error: expect.any(String) });
  await finalizeMediaOnStory(story, 'image');
  expect(story.media).toMatchObject({ status: 'ready', image: { high: asset } });
  await finalizeMediaOnStory(story, 'image');
  expect(render).toHaveBeenCalledTimes(2);
});

test('shared media schema retains image assets and crop for both parent models', () => {
  const { Story } = require('@models/story.model');
  const story = new Story({ authorType: 'buyer', authorId: '507f1f77bcf86cd799439011', kind: 'image', expiresAt: new Date(), media: { rawKey: 'raw', status: 'ready', crop: { left: 1, top: 2, width: 3, height: 4 }, image: { url: asset.url, width: 800, height: 600, ...result } } });
  expect(story.toObject().media).toMatchObject({ crop: { left: 1, top: 2, width: 3, height: 4 }, image: { original: asset, display: asset, thumbnail: asset } });
});
