import { seedVendorSessionToken, signAdminSessionToken } from '@/__tests__/helpers/auth';
import request from 'supertest';
import sharp from 'sharp';
import app from '@/app';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { seedPublishedEvent } from '../../__tests__/helpers/fixtures';

jest.mock('@utils/r2.service', () => ({
  R2Service: {
    getEventMediaFolder: jest.fn((id: string, type: string) => `events/${id}/${type}`),
    generateMediaKey: jest.fn((folder: string, name: string) => `${folder}/123-${name}`),
    putImmutableBuffer: jest.fn(async () => ({})),
    publicUrl: jest.fn((key: string) => `https://cdn.test/${key}`),
    getPublicUrl: jest.fn((key: string) => `https://cdn.test/${key}`),
  },
}));

const JWT_SECRET = process.env['JWT_SECRET'] || 'your-secret-key';
const superAdmin = async () => await signAdminSessionToken();
let PNG: Buffer;
beforeAll(async () => { PNG = await sharp({ create: { width: 40, height: 20, channels: 3, background: 'red' } }).png().toBuffer(); });

beforeAll(connectTestDb);
afterEach(clearTestDb);
afterAll(disconnectTestDb);

it('uploads artwork to the event wristbands folder and returns the CDN url', async () => {
  const { eventId } = await seedPublishedEvent({});
  const res = await request(app)
    .post(`/api/media/events/${eventId}/wristband`)
    .set('Authorization', `Bearer ${await superAdmin()}`)
    .field('artworkCrops', JSON.stringify([{ left: 2, top: 3, width: 10, height: 8 }]))
    .attach('artwork', PNG, { filename: 'bg.png', contentType: 'image/png' });
  expect(res.status).toBe(201);
  expect(res.body.data.url).toMatch(new RegExp(`^https://cdn.test/events/${eventId}/wristbands/.+/print\\.png$`));
});

it('403s for a plain organizer token', async () => {
  const { eventId, vendorId } = await seedPublishedEvent({});
  const t = await seedVendorSessionToken(vendorId, { permissions: [] });
  const res = await request(app)
    .post(`/api/media/events/${eventId}/wristband`)
    .set('Authorization', `Bearer ${t}`)
    .attach('artwork', PNG, { filename: 'bg.png', contentType: 'image/png' });
  expect(res.status).toBe(403);
});

it('preserves valid QR SVG bytes as a vector', async () => {
  const { eventId } = await seedPublishedEvent({});
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>');
  const res = await request(app)
    .post(`/api/media/events/${eventId}/qrcode`)
    .set('Authorization', `Bearer ${await superAdmin()}`)
    .attach('qrcode', svg, { filename: 'qr.svg', contentType: 'image/svg+xml' });
  expect(res.status).toBe(200);
  expect(res.body.data.media.url).toMatch(/\.svg$/);
  const { R2Service } = require('@utils/r2.service');
  expect(R2Service.putImmutableBuffer).toHaveBeenCalledWith(expect.stringMatching(/\.svg$/), svg, 'image/svg+xml');
});
