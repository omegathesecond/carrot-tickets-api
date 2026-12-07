import { UpdateController } from '@controllers/update.controller';
import { resolveDownloadMedia } from '@services/updateDownload.service';
import { createDownloadCopy } from '@services/transcode.client';
import { resolveActorFromRequest } from '@utils/socialActor.util';
import { HttpError } from '@utils/httpError.util';
import { resetBuckets } from '@utils/rateLimit.util';
jest.mock('@services/updateDownload.service', () => ({ resolveDownloadMedia: jest.fn() }));
jest.mock('@services/transcode.client', () => ({ createDownloadCopy: jest.fn(), triggerTranscode: jest.fn() }));
jest.mock('@utils/socialActor.util', () => ({ resolveActorFromRequest: jest.fn(), isActorAuthorOf: jest.fn() }));
const media = { key: 'updates/raw/a.jpg', kind: 'image' };
const request = () => ({ params: { id: '123456789012345678901234', index: '0' }, query: { surface: 'home' }, headers: {}, ip: 'test' } as any);
const response = () => { const r: any = { req: { originalUrl: '/test' }, status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), setHeader: jest.fn(), send: jest.fn() }; return r; };
beforeEach(() => { jest.resetAllMocks(); resetBuckets(); (resolveActorFromRequest as jest.Mock).mockResolvedValue(null); (resolveDownloadMedia as jest.Mock).mockResolvedValue(media); (createDownloadCopy as jest.Mock).mockResolvedValue({ bytes: Buffer.from('copy'), type: 'image/png', extension: 'png' }); });
test('returns only the generated copy after rechecking visibility', async () => {
  const res = response(); await UpdateController.download(request(), res);
  expect(resolveDownloadMedia).toHaveBeenCalledTimes(2);
  expect(res.send).toHaveBeenCalledWith(Buffer.from('copy'));
  expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
});
test('does not return a copy if access changes during conversion', async () => {
  (resolveDownloadMedia as jest.Mock).mockResolvedValueOnce(media).mockRejectedValueOnce(new HttpError(404, 'Media unavailable'));
  const res = response(); await UpdateController.download(request(), res);
  expect(res.status).toHaveBeenCalledWith(404); expect(res.send).not.toHaveBeenCalled();
});
test('rejects invalid authentication before media resolution', async () => {
  const req = request(); req.headers.authorization = 'Bearer invalid';
  const res = response(); await UpdateController.download(req, res);
  expect(res.status).toHaveBeenCalledWith(401); expect(resolveDownloadMedia).not.toHaveBeenCalled();
});
test('reports processing failures without returning the original', async () => {
  (createDownloadCopy as jest.Mock).mockRejectedValue(new Error('offline'));
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const res = response(); await UpdateController.download(request(), res);
  expect(res.status).toHaveBeenCalledWith(500); expect(res.send).not.toHaveBeenCalled(); log.mockRestore();
});
