import { resolveDownloadMedia } from '@services/updateDownload.service';
import { Update } from '@models/update.model';
import { BlockService } from '@services/block.service';

jest.mock('@models/update.model', () => ({ Update: { findById: jest.fn() } }));
jest.mock('@services/block.service', () => ({ BlockService: { isBlockedEitherWay: jest.fn() } }));
const id = '123456789012345678901234';
const actor = { type: 'buyer' as const, id: 'aaaaaaaaaaaaaaaaaaaaaaaa' };
const post = () => ({ status: 'active', authorId: 'bbbbbbbbbbbbbbbbbbbbbbbb', kind: 'image', media: [{ status: 'ready', rawKey: 'updates/raw/a.jpg', image: { url: 'https://example.test/a' } }] });
const setPost = (value: any) => (Update.findById as jest.Mock).mockReturnValue({ lean: jest.fn().mockResolvedValue(value) });
beforeEach(() => { jest.resetAllMocks(); setPost(post()); (BlockService.isBlockedEitherWay as jest.Mock).mockResolvedValue(false); });

test('resolves only the selected ready item from live state', async () => {
  await expect(resolveDownloadMedia(id, 0, 'home', actor)).resolves.toEqual({ kind: 'image', key: 'updates/raw/a.jpg', source: 'updates' });
  await expect(resolveDownloadMedia(id, 1, 'home', actor)).rejects.toMatchObject({ statusCode: 404 });
});
test.each([{ status: 'removed' }, { hiddenFromHomeAt: new Date() }, { activitySource: { id } }, { media: [{ status: 'processing' }] }])('refuses unavailable post state %j', async patch => {
  setPost({ ...post(), ...patch });
  await expect(resolveDownloadMedia(id, 0, 'home', actor)).rejects.toMatchObject({ statusCode: 404 });
});
test('enforces discover moderation and blocks in either direction', async () => {
  setPost({ ...post(), hiddenFromDiscoverAt: new Date() });
  await expect(resolveDownloadMedia(id, 0, 'discover', actor)).rejects.toMatchObject({ statusCode: 404 });
  setPost(post()); (BlockService.isBlockedEitherWay as jest.Mock).mockResolvedValue(true);
  await expect(resolveDownloadMedia(id, 0, 'home', actor)).rejects.toMatchObject({ statusCode: 404 });
});
test('uses the stored video even when its playback link has expired', async () => {
  setPost({ ...post(), kind: 'video', media: [{ status: 'ready', rawKey: 'updates/raw/original.mp4', video: { url: 'https://example.test/720.mp4' } }] });
  await expect(resolveDownloadMedia(id, 0, 'discover', null)).resolves.toEqual({ kind: 'video', key: 'updates/raw/original.mp4', source: 'updates' });
});

test('resolves an author-owned avatar and rejects another buyer’s key', async () => {
  const key = 'buyers/bbbbbbbbbbbbbbbbbbbbbbbb/avatar/1700000000000-avatar.jpg';
  setPost({ ...post(), authorType: 'buyer', media: [{ status: 'ready', rawKey: key, image: { url: 'https://example.test/avatar' } }] });
  await expect(resolveDownloadMedia(id, 0, 'home', actor)).resolves.toEqual({ kind: 'image', key, source: 'avatar' });
  setPost({ ...post(), authorType: 'buyer', media: [{ status: 'ready', rawKey: key.replace('bbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccc'), image: { url: 'https://example.test/avatar' } }] });
  await expect(resolveDownloadMedia(id, 0, 'home', actor)).rejects.toMatchObject({ statusCode: 404 });
});


test('downloads the selected high-resolution crop for a new profile post', async () => {
  const key = 'buyers/bbbbbbbbbbbbbbbbbbbbbbbb/avatar/12345678-1234-1234-1234-123456789abc/high.webp';
  setPost({ ...post(), authorType: 'buyer', media: [{ status: 'ready', rawKey: 'buyers/bbbbbbbbbbbbbbbbbbbbbbbb/avatar/originals/private.jpg', image: { url: 'https://example.test/avatar', high: { key } } }] });
  await expect(resolveDownloadMedia(id, 0, 'home', actor)).resolves.toEqual({ kind: 'image', key, source: 'avatar' });
});

test('downloads only the published high crop of a social image, never its private original', async () => {
  const key = 'updates/images/12345678-1234-1234-1234-123456789abc/high.webp';
  setPost({...post(), media: [{status: 'ready', rawKey: 'updates/raw/private.jpg', crop: {left: 10, top: 10, width: 20, height: 20}, image: {url: 'https://example.test/high.webp', high: {key}}}]});
  await expect(resolveDownloadMedia(id, 0, 'home', actor)).resolves.toEqual({kind: 'image', key, source: 'updates'});
  setPost({...post(), media: [{status: 'ready', rawKey: 'updates/raw/private.jpg', image: {url: 'https://example.test/high.webp', high: {key: 'updates/images/originals/private.jpg'}}}]});
  await expect(resolveDownloadMedia(id, 0, 'home', actor)).rejects.toMatchObject({statusCode: 404});
});
