import express from 'express';
import request from 'supertest';
import { enforceOnboarding } from '@middleware/onboarding.middleware';
import { TicketsAuthService } from '@services/ticketsAuth.service';
import { resolveActorFromRequest } from '@utils/socialActor.util';
import { Update } from '@models/update.model';
import { OnboardingService } from '@services/onboarding.service';
import { Vendor } from '@models/vendor.model';

jest.mock('@utils/socialActor.util', () => ({ ...jest.requireActual('@utils/socialActor.util'), resolveActorFromRequest: jest.fn() }));
jest.mock('@services/onboarding.service', () => ({ OnboardingService: { status: jest.fn() } }));
jest.mock('@models/update.model', () => ({ Update: { findById: jest.fn() } }));
jest.mock('@models/vendor.model', () => ({ Vendor: { findById: jest.fn() } }));
const app = express();
app.use(enforceOnboarding);
app.use((_req, res) => { res.json({ reached: true }); });
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).json({ error: err.message }); });
const status = jest.mocked(OnboardingService.status);

describe.each(['buyer', 'vendor'] as const)('%s server onboarding', (type) => {
  beforeEach(() => {
    jest.spyOn(TicketsAuthService, 'verifyAndResolveSession').mockResolvedValue({ userType: type } as never);
    jest.mocked(resolveActorFromRequest).mockResolvedValue({ type, id: 'own-id' });
    status.mockResolvedValue({ actorId: 'own-id', actorType: type, username: type === 'buyer' ? 'own-name' : null, followingCount: 0, mediaCount: 0, canBrowse: false, canViewProfiles: false, hasProfilePhoto: true });
  });
  afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); });
  const social = type === 'buyer' ? '/api/social' : '/api/tickets/social';
  it.each(['/api/public/feed', '/API/PUBLIC/FEED', '/api/public/%66eed', '/api/public/activity-feed', '/api/public/updates/post-id', '/api/public/services', '/api/marketplace/opportunities', `${social}/recommendations`, `${social}/stories`])('blocks direct browse read %s', async (path) => {
    const res = await request(app).get(path).set('Authorization', 'Bearer valid');
    expect(res.status).toBe(403); expect(res.body.error).toBe('FOLLOWING_REQUIRED');
  });
  it.each(['/api/public/events', '/api/public/events?search=show', '/api/public/events/live', '/api/public/events/nearby', '/api/public/events/event-id', '/api/public/events/event-id/menu', '/api/public/events/event-id/reviews', '/api/public/events/event-id/share-earn', '/api/public/calendar', '/api/public/activity', `${social}/me/following/events`, '/API/PUBLIC/%65VENTS/event-id/'])('keeps ticket buying independent of social requirements and failures: %s', async (path) => {
    status.mockRejectedValue(new Error('Social onboarding unavailable'));
    const res = await request(app).get(path).set('Authorization', 'Bearer valid');
    expect(res.status).toBe(200);
    expect(res.body.reached).toBe(true);
    expect(status).not.toHaveBeenCalled();
  });
  it('allows account search without a follow requirement', async () => {
    status.mockRejectedValue(new Error('Social onboarding unavailable'));
    expect((await request(app).get(`${social}/users/search?q=alice`).set('Authorization', 'Bearer valid')).status).toBe(200);
    expect(status).not.toHaveBeenCalled();
  });
  it.each(['/api/community/111111111111111111111111', '/api/community/111111111111111111111111/members', '/api/community/111111111111111111111111/questions', '/api/community/channels/222222222222222222222222/messages', '/api/community/channels/222222222222222222222222/pins'])('allows event community read %s', async (path) => {
    expect((await request(app).get(path).set('Authorization', 'Bearer valid')).status).toBe(200);
    expect(status).not.toHaveBeenCalled();
  });
  it.each(['/api/community/questions/mine', '/api/community/questions/111111111111111111111111', '/api/community/111111111111111111111111/other'])('keeps other community reads gated %s', async (path) => {
    expect((await request(app).get(path).set('Authorization', 'Bearer valid')).body.error).toBe('FOLLOWING_REQUIRED');
  });
  it('does not exempt event social votes from the follow requirement', async () => {
    expect((await request(app).get('/api/public/events/event-id/vote').set('Authorization', 'Bearer valid')).status).toBe(403);
  });
  it.each([`${social}/users/other`, '/api/public/services/other', '/api/public/services/other/reviews', '/api/public/updates/by/buyer/other'])('blocks profile/media read %s', async (path) => {
    const res = await request(app).get(path).set('Authorization', 'Bearer valid');
    expect(res.status).toBe(403); expect(res.body.error).toBe('MEDIA_REQUIRED');
  });
  it('allows organizer profiles without media', async () => {
    expect((await request(app).get('/api/public/organizers/other').set('Authorization', 'Bearer valid')).status).toBe(200);
  });
  it.each([undefined, null, 'events', 'both'])('allows organizer posts with operatorType %s without media', async (operatorType) => {
    jest.mocked(Vendor.findById).mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ operatorType }) }) } as never);
    expect((await request(app).get('/api/public/updates/by/vendor/111111111111111111111111').set('Authorization', 'Bearer valid')).status).toBe(200);
    expect(status).not.toHaveBeenCalled();
  });
  it.each([{ operatorType: 'services' }, null])('keeps service or missing vendor posts gated: %j', async (vendor) => {
    jest.mocked(Vendor.findById).mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(vendor) }) } as never);
    const res = await request(app).get('/api/public/updates/by/vendor/111111111111111111111111').set('Authorization', 'Bearer valid');
    expect(res.status).toBe(403); expect(res.body.error).toBe('MEDIA_REQUIRED');
  });
  it('unlocks browse independently of media and checks again after counts change', async () => {
    const initial = await OnboardingService.status({ type, id: 'own-id' });
    status.mockResolvedValue({ ...initial, followingCount: 10, canBrowse: true });
    expect((await request(app).get('/api/public/feed').set('Authorization', 'Bearer valid')).status).toBe(200);
    expect((await request(app).get(`${social}/users/other`).set('Authorization', 'Bearer valid')).status).toBe(403);
    status.mockResolvedValue(initial);
    expect((await request(app).get('/api/public/feed').set('Authorization', 'Bearer valid')).status).toBe(403);
  });
  it('unlocks profiles independently of follows', async () => {
    status.mockResolvedValue({ ...await OnboardingService.status({ type, id: 'own-id' }), mediaCount: 3, canViewProfiles: true });
    expect((await request(app).get(`${social}/users/other`).set('Authorization', 'Bearer valid')).status).toBe(200);
    expect((await request(app).get('/api/public/feed').set('Authorization', 'Bearer valid')).status).toBe(403);
  });
  it.each([`${social}/me/onboarding`, `${social}/me`, `${social}/suggestions/people`, '/api/public/my-tickets', '/api/public/profile', '/api/media/upload-url', '/api/public/events/event-id/preparation', `/api/public/updates/by/${type}/own-id`])('keeps recovery available %s', async (path) => {
    expect((await request(app).get(path).set('Authorization', 'Bearer valid')).status).toBe(200);
  });
  it('allows three owner video polls without follows and unlocks profiles independently', async () => {
    const lean = jest.fn().mockResolvedValue({ authorType: type, authorId: 'own-id' });
    const select = jest.fn().mockReturnValue({ lean });
    jest.mocked(Update.findById).mockReturnValue({ select } as never);
    for (const id of ['111111111111111111111111', '222222222222222222222222', '333333333333333333333333']) {
      expect((await request(app).get(`/api/public/updates/${id}`).set('Authorization', 'Bearer valid')).status).toBe(200);
    }
    status.mockResolvedValue({ ...await OnboardingService.status({ type, id: 'own-id' }), mediaCount: 3, canViewProfiles: true });
    expect((await request(app).get(`${social}/users/other`).set('Authorization', 'Bearer valid')).status).toBe(200);
    expect((await request(app).get('/api/public/feed').set('Authorization', 'Bearer valid')).status).toBe(403);
  });
  it.each([
    { authorType: type, authorId: 'other-id' },
    { authorType: type === 'buyer' ? 'vendor' : 'buyer', authorId: 'own-id' },
    null,
  ])('keeps non-owner or missing update reads gated: %j', async (update) => {
    jest.mocked(Update.findById).mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(update) }) } as never);
    const res = await request(app).get('/api/public/updates/111111111111111111111111').set('Authorization', 'Bearer valid');
    expect(res.status).toBe(403); expect(res.body.error).toBe('FOLLOWING_REQUIRED');
  });
  it('keeps comments gated even on an owned update', async () => {
    const res = await request(app).get('/api/public/updates/111111111111111111111111/comments').set('Authorization', 'Bearer valid');
    expect(res.status).toBe(403); expect(res.body.error).toBe('FOLLOWING_REQUIRED');
    expect(Update.findById).not.toHaveBeenCalled();
  });
  it('surfaces owner lookup failures', async () => {
    jest.mocked(Update.findById).mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockRejectedValue(new Error('database unavailable')) }) } as never);
    expect((await request(app).get('/api/public/updates/111111111111111111111111').set('Authorization', 'Bearer valid')).status).toBe(500);
  });
  it('keeps follow and upload writes available', async () => {
    for (const path of [`${social}/follow`, '/api/public/updates', '/api/tickets/updates', '/api/media/upload']) {
      expect((await request(app).post(path).set('Authorization', 'Bearer valid')).status).toBe(200);
    }
    expect(status).not.toHaveBeenCalled();
  });
  it('keeps own profile available', async () => {
    const path = type === 'buyer' ? `${social}/users/OWN-NAME` : '/api/public/organizers/own-id';
    expect((await request(app).get(path).set('Authorization', 'Bearer valid')).status).toBe(200);
  });
  it('does not disguise dependency failures as success', async () => {
    status.mockRejectedValue(new Error('database unavailable'));
    expect((await request(app).get('/api/public/feed').set('Authorization', 'Bearer valid')).status).toBe(500);
  });
  it('preserves anonymous public browsing', async () => {
    expect((await request(app).get('/api/public/feed')).status).toBe(200);
    expect(status).not.toHaveBeenCalled();
  });
});
