import sharp from 'sharp';
import { createImageRenditions, MAX_IMAGE_BYTES } from '../imageRenditions.service';
import { hasUploadedProfilePhoto } from '@utils/profilePhoto.util';

const objects = new Map<string, Buffer>();
const put = jest.fn(async (key: string, data: Buffer, _contentType: string) => { objects.set(key, Buffer.from(data)); });
jest.mock('@utils/updatesR2', () => ({ updatesR2: {
  publicUrl: (key: string) => `https://cdn.example/${key}`,
  putImmutableBuffer: (...args: [string, Buffer, string]) => put(...args),
} }));

beforeEach(() => { objects.clear(); put.mockClear(); });

it.each(['buyer', 'vendor'] as const)('recognizes the actual %s upload output as an account-owned profile photo', async (type) => {
  const previous = process.env.R2_PUBLIC_URL;
  process.env.R2_PUBLIC_URL = 'https://tickets.test';
  try {
    const id = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const folder = type === 'buyer' ? `buyers/${id}/avatar` : `vendors/${id}/logo`;
    const storage = { publicUrl: (key: string) => `https://tickets.test/${key}`,
      putImmutableBuffer: async () => {} };
    const input = await sharp({ create: { width: 20, height: 20, channels: 3, background: 'blue' } }).jpeg().toBuffer();
    const result = await createImageRenditions(input, undefined, storage, folder);
    expect(hasUploadedProfilePhoto(type, id, result.high.url)).toBe(true);
    expect(hasUploadedProfilePhoto(type, 'bbbbbbbbbbbbbbbbbbbbbbbb', result.high.url)).toBe(false);
    expect(hasUploadedProfilePhoto(type, id, result.original.url)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.R2_PUBLIC_URL;
    else process.env.R2_PUBLIC_URL = previous;
  }
});

it('preserves exact original and crops derivatives without enlarging', async () => {
  const input = await sharp({ create: { width: 120, height: 80, channels: 3, background: '#fe2010' } }).jpeg().toBuffer();
  const result = await createImageRenditions(input, { left: 10, top: 5, width: 60, height: 40 });
  expect(objects.get(result.original.key)).toEqual(input);
  expect(result.crop).toEqual({ left: 10, top: 5, width: 60, height: 40 });
  for (const asset of [result.high, result.display, result.thumbnail]) {
    expect([asset.width, asset.height]).toEqual([60, 40]);
    expect((await sharp(objects.get(asset.key)!).metadata()).format).toBe('webp');
  }
  expect(new Set([...objects.keys()]).size).toBe(4);
  expect(result.original.key.split('/').slice(-1)[0]!).not.toContain(result.high.key.split('/').slice(-2)[0]!);
  const second = await createImageRenditions(input);
  expect(second.original.key).not.toBe(result.original.key);
});

it('auto-orients pixels while retaining original bytes', async () => {
  const input = await sharp({ create: { width: 40, height: 20, channels: 3, background: 'red' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const result = await createImageRenditions(input);
  expect([result.original.width, result.original.height]).toEqual([20, 40]);
  expect([result.high.width, result.high.height]).toEqual([20, 40]);
  expect(objects.get(result.original.key)).toEqual(input);
});

it('rejects invalid data, oversized input and invalid crops before storage', async () => {
  await expect(createImageRenditions(Buffer.from('not an image'))).rejects.toThrow();
  await expect(createImageRenditions(Buffer.alloc(MAX_IMAGE_BYTES + 1))).rejects.toThrow();
  const input = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).png().toBuffer();
  await expect(createImageRenditions(input, { left: 5, top: 0, width: 6, height: 1 })).rejects.toThrow('Invalid image crop');
  expect(put).not.toHaveBeenCalled();
});

it('propagates storage errors', async () => {
  const input = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).png().toBuffer();
  put.mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(createImageRenditions(input)).rejects.toThrow('storage unavailable');
});


it('applies crop coordinates after EXIF orientation', async () => {
  const pixels = Buffer.alloc(40 * 20 * 3);
  for (let y = 0; y < 20; y++) for (let x = 0; x < 40; x++) {
    const offset = (y * 40 + x) * 3;
    pixels[offset] = y < 10 ? 255 : 0;
    pixels[offset + 2] = y < 10 ? 0 : 255;
  }
  const input = await sharp(pixels, { raw: { width: 40, height: 20, channels: 3 } }).jpeg({ quality: 100 }).withMetadata({ orientation: 6 }).toBuffer();
  const result = await createImageRenditions(input, { left: 0, top: 0, width: 10, height: 40 });
  const { data } = await sharp(objects.get(result.high.key)!).raw().toBuffer({ resolveWithObject: true });
  expect([result.high.width, result.high.height]).toEqual([10, 40]);
  expect(data[2]!).toBeGreaterThan(data[0]!);
});

it('uses the supplied storage namespace and retains a high-resolution rendition', async () => {
  const writes = new Map<string, Buffer>();
  const storage = { publicUrl: (key: string) => `https://tickets.test/${key}`,
    putImmutableBuffer: async (key: string, data: Buffer) => { writes.set(key, Buffer.from(data)); } };
  const input = await sharp({ create: { width: 3000, height: 2, channels: 3, background: 'blue' } }).png().toBuffer();
  const result = await createImageRenditions(input, undefined, storage, 'events/e/poster');
  expect(result.high.width).toBe(3000);
  expect(result.display.width).toBe(1280);
  expect(result.original.key).toMatch(/^events\/e\/poster\/originals\//);
  expect(writes.get(result.original.key)).toEqual(input);
  expect(put).not.toHaveBeenCalled();
});

 it('retains the original and produces a cropped, non-upscaled PNG for printing', async () => {
  const input = await sharp({ create: { width: 50, height: 30, channels: 3, background: 'blue' } }).png().toBuffer();
  const result = await createImageRenditions(input, { left: 2, top: 3, width: 20, height: 10 }, undefined, 'wristbands', true);
  expect(objects.get(result.original.key)).toEqual(input);
  expect([result.print!.width, result.print!.height]).toEqual([20, 10]);
  expect((await sharp(objects.get(result.print!.key)!).metadata()).format).toBe('png');
});
