import express, { Request, Response } from 'express';
import request from 'supertest';
import { admitMultipartImages, communityEventUpload, finishMultipartImages, handleMulterError } from '../media.middleware';

it('rejects gallery requests whose combined image bytes exceed 40 MiB', async () => {
  const app = express();
  const handler = jest.fn(async (_req: Request, res: Response) => { res.json({ success: true }); });
  app.post('/upload', admitMultipartImages, communityEventUpload, handleMulterError, finishMultipartImages(handler));
  const file = Buffer.alloc(21 * 1024 * 1024, 1);
  const response = await request(app).post('/upload')
    .attach('poster', file, { filename: 'poster.jpg', contentType: 'image/jpeg' })
    .attach('media', file, { filename: 'media.jpg', contentType: 'image/jpeg' });
  expect(response.status).toBe(400);
  expect(handler).not.toHaveBeenCalled();
});
