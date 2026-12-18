import express from 'express';
import request from 'supertest';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import socialRoutes from '@routes/social.route';
import vendorSocialRoutes from '@routes/vendorSocial.route';
import { connectTestDb, clearTestDb, disconnectTestDb } from '@/__tests__/helpers/mongo';
import { signBuyerSessionToken, signStaffSessionToken } from '@/__tests__/helpers/auth';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';

const app = express();
app.use(express.json());
app.use('/api/social', socialRoutes);
app.use('/api/tickets/social', vendorSocialRoutes);
const previous = process.env.R2_PUBLIC_URL;
beforeAll(async () => { process.env.R2_PUBLIC_URL = 'https://cdn.example.test'; await connectTestDb(); });
afterEach(clearTestDb);
afterAll(async () => { await disconnectTestDb(); if (previous === undefined) delete process.env.R2_PUBLIC_URL; else process.env.R2_PUBLIC_URL = previous; });

it.each(['1796814207471-avatar.jpg', '12345678-1234-4234-8234-123456789abc/high.webp'])('checks persisted buyer upload ownership for %s through the authenticated own-profile route', async (filename) => {
  const buyer = await Buyer.create({ phone: '+26878000123', password: 'secret123', name: 'Buyer' });
  const token = await signBuyerSessionToken(buyer.phone!);
  const get = () => request(app).get('/api/social/me').set('Authorization', `Bearer ${token}`);
  expect((await get()).body.data.hasUploadedProfilePhoto).toBe(false);
  buyer.avatarUrl = 'https://working-external.test/generated.png'; await buyer.save();
  expect((await get()).body.data.hasUploadedProfilePhoto).toBe(false);
  buyer.avatarUrl = `https://cdn.example.test/buyers/${buyer.id}/avatar/${filename}`; await buyer.save();
  const uploaded = await get(); expect(uploaded.status).toBe(200);
  expect(uploaded.body.data.hasUploadedProfilePhoto).toBe(true);
});
it.each(['1796814207471-logo.png', '12345678-1234-4234-8234-123456789abc/high.webp'])('uses the organizer owner upload namespace for brand photo %s', async (filename) => {
  const vendor = await Vendor.create({ businessName: 'Brand', password: 'secret123' });
  vendor.logoUrl = `https://cdn.example.test/vendors/${vendor.id}/logo/${filename}`; await vendor.save();
  const token = await signStaffSessionToken(vendor.id, [TicketsPermission.EDIT_BRAND]);
  const res = await request(app).get('/api/tickets/social/me').set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200); expect(res.body.data.hasUploadedProfilePhoto).toBe(true);
});
