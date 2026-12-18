import { hasUploadedProfilePhoto } from '../profilePhoto.util';

const id = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const base = 'https://cdn.example.test';
const photo = `${base}/buyers/${id}/avatar/1796814207471-avatar.jpg`;
const previous = process.env.R2_PUBLIC_URL;
beforeEach(() => { process.env.R2_PUBLIC_URL = base; });
afterAll(() => { if (previous === undefined) delete process.env.R2_PUBLIC_URL; else process.env.R2_PUBLIC_URL = previous; });

it('accepts only the explicit upload namespace belonging to that account', () => {
  expect(hasUploadedProfilePhoto('buyer', id, photo)).toBe(true);
  expect(hasUploadedProfilePhoto('buyer', 'bbbbbbbbbbbbbbbbbbbbbbbb', photo)).toBe(false);
  expect(hasUploadedProfilePhoto('vendor', id, photo)).toBe(false);
  expect(hasUploadedProfilePhoto('vendor', id, `${base}/vendors/${id}/logo/1796814207471-logo.webp`)).toBe(true);
});
it.each([undefined, '', 'invalid', 'https://dicebear.com/avatar.svg', `${base}/default.png`, `${base}/buyers/${id}/avatar/default.png`, photo.replace('.jpg', '.svg'), photo.replace(base, 'https://foreign.test'), photo + '?placeholder=1', photo + '#avatar'])('rejects non-uploaded profile source %s', (url) => {
  expect(hasUploadedProfilePhoto('buyer', id, url)).toBe(false);
});
it('surfaces missing storage configuration rather than accepting an unverified upload', () => {
  delete process.env.R2_PUBLIC_URL;
  expect(() => hasUploadedProfilePhoto('buyer', id, photo)).toThrow('R2_PUBLIC_URL');
});

describe('processed profile photos', () => {
  const rendition = `${base}/buyers/${id}/avatar/12345678-1234-4234-8234-123456789abc/high.webp`;
  it('accepts the saved rendition under a configured CDN path prefix', () => {
    process.env.R2_PUBLIC_URL = `${base}/tickets`;
    expect(hasUploadedProfilePhoto('buyer', id, rendition.replace(base, `${base}/tickets`))).toBe(true);
    expect(hasUploadedProfilePhoto('buyer', id, rendition)).toBe(false);
  });
  it.each([
    rendition.replace(base, 'https://foreign.test'),
    rendition.replace('/buyers/', '/vendors/'),
    rendition.replace('/avatar/', '/logo/'),
    rendition.replace('12345678-1234-4234-8234-123456789abc', 'not-an-upload'),
    rendition.replace('/high.webp', '/originals/high.webp'),
    rendition.replace('/high.webp', '/thumbnail.webp'),
    rendition.replace('/high.webp', '/high.svg'),
    rendition + '?placeholder=1',
    rendition + '#avatar',
    rendition.replace('https://', 'https://user:password@'),
  ])('rejects an untrusted or non-profile rendition %s', (url) => {
    expect(hasUploadedProfilePhoto('buyer', id, url)).toBe(false);
  });
});
