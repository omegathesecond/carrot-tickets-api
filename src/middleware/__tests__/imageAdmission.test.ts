import { EventEmitter } from 'events';
import { admitMultipartImages, finishMultipartImages } from '../media.middleware';

it('rejects concurrent requests and releases admission after an upload handler finishes', async () => {
  const req: any = { complete: true };
  const res: any = new EventEmitter();
  const next = jest.fn();
  admitMultipartImages(req, res, next);
  expect(next).toHaveBeenCalledTimes(1);
  const rejected: any = new EventEmitter();
  rejected.status = jest.fn().mockReturnValue(rejected);
  rejected.json = jest.fn();
  admitMultipartImages({} as any, rejected, jest.fn());
  expect(rejected.status).toHaveBeenCalledWith(503);
  await finishMultipartImages(async () => undefined)(req, res);
  const after = jest.fn();
  const nextResponse: any = new EventEmitter();
  admitMultipartImages({ complete: true } as any, nextResponse, after);
  expect(after).toHaveBeenCalledTimes(1);
  nextResponse.emit('finish');
});
