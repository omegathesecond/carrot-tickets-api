import { multipartCrops, uploadMultipartImage } from '../multipartImage.service';
import { ImageAssetRecord } from '@models/imageAsset.model';
import { createImageRenditions } from '../imageRenditions.service';
jest.mock('@models/imageAsset.model', () => ({ ImageAssetRecord: { create: jest.fn() } }));
jest.mock('../imageRenditions.service', () => ({
  validateImageCrop: (c: any) => c && [c.left, c.top, c.width, c.height].every(Number.isSafeInteger) && c.left >= 0 && c.top >= 0 && c.width > 0 && c.height > 0,
  withImageAdmission: (f: any) => f(), createImageRenditions: jest.fn(),
}));
it('validates crop arrays against file count and rejects invalid geometry', () => {
  expect(multipartCrops({ mediaCrops: '[null,{"left":1,"top":2,"width":3,"height":4}]' }, 'media', 2)).toEqual([undefined, { left: 1, top: 2, width: 3, height: 4 }]);
  expect(() => multipartCrops({ mediaCrops: '[null]' }, 'media', 2)).toThrow();
  expect(() => multipartCrops({ mediaCrops: '[{"left":-1,"top":0,"width":1,"height":1}]' }, 'media', 1)).toThrow();
});
it('stores recovery metadata before returning the selected rendition and propagates failures', async () => {
  const asset = { high: { url: 'high' }, original: { key: 'secret' } };
  (createImageRenditions as jest.Mock).mockResolvedValue(asset);
  (ImageAssetRecord.create as jest.Mock).mockResolvedValue({});
  expect(await uploadMultipartImage({ buffer: Buffer.from('source') } as any, 'events/e/poster')).toBe(asset);
  expect(ImageAssetRecord.create).toHaveBeenCalledWith({ publicUrl: 'high', asset });
  (ImageAssetRecord.create as jest.Mock).mockRejectedValueOnce(new Error('database unavailable'));
  await expect(uploadMultipartImage({ buffer: Buffer.from('source') } as any, 'events/e/poster')).rejects.toThrow('database unavailable');
});
