import { uploadMultipartImage } from '@services/multipartImage.service';
jest.mock('@services/multipartImage.service', () => ({
  ...jest.requireActual('@services/multipartImage.service'),
  uploadMultipartImage: jest.fn(async (_file: unknown, folder: string) => ({ high: { key: `${folder}/high.webp`, url: `https://cdn.test/${folder}/high.webp` } })),
}));
import { seedVendorSessionToken } from '@/__tests__/helpers/auth';
import request from 'supertest';
import app from '@/app';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { Vendor } from '@models/vendor.model';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';

// This repo's test suite is Jest (see jest.config.js / package.json "test": "jest"),
// not vitest — mirrors the mocking style already used in wristbandMedia.route.test.ts
// (jest.mock('@utils/r2.service', ...factory...)) rather than vi.mock/vi.spyOn.
jest.mock('@utils/r2.service', () => ({
  R2Service: {
    generateMediaKey: jest.fn((folder: string, name: string) => `${folder}/123-${name}`),
    uploadBufferToR2: jest.fn(async () => ({})),
    getPublicUrl: jest.fn((key: string) => `https://cdn.test/${key}`),
    deleteEventMediaByUrl: jest.fn(async () => undefined),
  },
}));

import { R2Service } from '@utils/r2.service';

const JWT_SECRET = process.env['JWT_SECRET'] || 'test-secret-key';

const sessionToken = (vendorId: string, permissions: string[] = [TicketsPermission.EDIT_BRAND]) => seedVendorSessionToken(vendorId, { permissions });

async function seedVendor() {
  return Vendor.create({
    businessName: 'Carrot Live',
    email: 'org-logo@example.com',
    password: 'secret123',
    phoneNumber: '+26878000097',
  });
}

describe('POST /api/tickets/organizer/profile/logo', () => {
  beforeAll(connectTestDb);
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('uploads the logo to R2 and returns the public URL', async () => {
    const vendor = await seedVendor();
    const res = await request(app)
      .post('/api/tickets/organizer/profile/logo')
      .set('Authorization', `Bearer ${await sessionToken(String(vendor._id))}`)
      .attach('logo', Buffer.from('fakeimage'), { filename: 'logo.png', contentType: 'image/png' });

    expect(res.status).toBe(200);
    expect(res.body.data.logoUrl).toContain(`/vendors/${String(vendor._id)}/logo/`);
    expect(uploadMultipartImage).toHaveBeenCalledWith(expect.anything(), `vendors/${String(vendor._id)}/logo`, undefined);
  });

  it('400s when no file is attached', async () => {
    const vendor = await seedVendor();
    const res = await request(app)
      .post('/api/tickets/organizer/profile/logo')
      .set('Authorization', `Bearer ${await sessionToken(String(vendor._id))}`);

    expect(res.status).toBe(400);
  });

  it('403s a token that carries EDIT_EVENT but not EDIT_BRAND — brand identity is a different axis than events', async () => {
    const vendor = await seedVendor();
    const res = await request(app)
      .post('/api/tickets/organizer/profile/logo')
      .set('Authorization', `Bearer ${await sessionToken(String(vendor._id), [TicketsPermission.EDIT_EVENT])}`)
      .attach('logo', Buffer.from('fakeimage'), { filename: 'logo.png', contentType: 'image/png' });

    expect(res.status).toBe(403);
  });
});
