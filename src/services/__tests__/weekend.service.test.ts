import mongoose from 'mongoose';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { Buyer, IBuyer } from '@models/buyer.model';
import { Event } from '@models/event.model';
import { EventStatus } from '@interfaces/event.interface';
import { WeekendStatus } from '@models/weekendStatus.model';
import { WeekendRequest } from '@models/weekendRequest.model';
import { FollowService } from '@services/follow.service';
import { BlockService } from '@services/block.service';
import { WeekendService } from '@services/weekend.service';
import * as transcode from '@services/transcode.client';

const presignBuyer = { _id: new mongoose.Types.ObjectId() } as IBuyer;
const PLAN_MEDIA = [{ url: 'https://cdn.carrottickets.com/plan.jpg', type: 'image' as const }];
const DAY_MS = 24 * 60 * 60 * 1000;
let phoneCounter = 0;

async function seedBuyer(username: string): Promise<IBuyer> {
  phoneCounter += 1;
  return Buyer.create({ phone: `+2687840${String(1000 + phoneCounter)}`, password: 'secret1', username, avatarUrl: 'https://cdn.carrottickets.com/test/avatar.jpg' });
}

async function seedEvent(opts: { startInDays: number; status?: EventStatus }) {
  const now = Date.now();
  const startTime = new Date(now + opts.startInDays * DAY_MS);
  const event = await Event.create({
    vendorId: new mongoose.Types.ObjectId(),
    name: 'Weekend Test Event',
    venue: 'Test Venue',
    eventDate: startTime,
    startTime,
    endTime: new Date(startTime.getTime() + 3 * 60 * 60 * 1000),
    status: opts.status ?? EventStatus.PUBLISHED,
    publishedAt: new Date(now - 60 * 60 * 1000),
  });
  return event;
}

describe('WeekendService', () => {
  beforeAll(async () => {
    await connectTestDb();
    await WeekendStatus.init();
    await WeekendRequest.init();
  });
  beforeEach(() => { jest.spyOn(transcode, 'validateUploadedVideo').mockResolvedValue(); });
  afterEach(async () => { jest.restoreAllMocks(); await clearTestDb(); });
  afterAll(disconnectTestDb);

  describe('upsertStatus', () => {
    it('rejects an invalid statusType', async () => {
      const buyer = await seedBuyer('u_invalid');
      await expect(WeekendService.upsertStatus(buyer, { statusType: 'not_a_real_status' })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('requires a message for a custom status', async () => {
      const buyer = await seedBuyer('u_custom');
      await expect(WeekendService.upsertStatus(buyer, { statusType: 'custom' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(WeekendService.upsertStatus(buyer, { statusType: 'custom', message: '   ' })).rejects.toMatchObject({ statusCode: 400 });

      const dto = await WeekendService.upsertStatus(buyer, { statusType: 'custom', message: 'Chilling at the beach' });
      expect(dto.statusType).toBe('custom');
      expect(dto.message).toBe('Chilling at the beach');
    });

    it('defaults audience to public when omitted or invalid', async () => {
      const buyer = await seedBuyer('u_aud_default');
      const dto = await WeekendService.upsertStatus(buyer, { statusType: 'bored' });
      expect(dto.audience).toBe('public');

      const dto2 = await WeekendService.upsertStatus(buyer, { statusType: 'bored', audience: 'not-a-real-audience' });
      expect(dto2.audience).toBe('public');
    });

    it('requires at least one viewer id when audience is "selected"', async () => {
      const buyer = await seedBuyer('u_selected');
      await expect(WeekendService.upsertStatus(buyer, { statusType: 'bored', audience: 'selected' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(WeekendService.upsertStatus(buyer, { statusType: 'bored', audience: 'selected', selectedViewerIds: [] })).rejects.toMatchObject({ statusCode: 400 });

      const viewer = await seedBuyer('u_viewer_selected');
      const dto = await WeekendService.upsertStatus(buyer, { statusType: 'bored', audience: 'selected', selectedViewerIds: [String(viewer._id)] });
      expect(dto.audience).toBe('selected');
    });

    describe('going_to_event validation', () => {
      it('rejects a missing/invalid eventId', async () => {
        const buyer = await seedBuyer('u_gte_missing');
        await expect(WeekendService.upsertStatus(buyer, { statusType: 'going_to_event' })).rejects.toMatchObject({ statusCode: 400 });
        await expect(WeekendService.upsertStatus(buyer, { statusType: 'going_to_event', eventId: 'not-a-hex24' })).rejects.toMatchObject({ statusCode: 400 });
      });

      it('rejects an event that does not exist', async () => {
        const buyer = await seedBuyer('u_gte_notfound');
        await expect(
          WeekendService.upsertStatus(buyer, { statusType: 'going_to_event', eventId: String(new mongoose.Types.ObjectId()) })
        ).rejects.toMatchObject({ statusCode: 404 });
      });

      it('rejects an event that has already ended', async () => {
        const buyer = await seedBuyer('u_gte_ended');
        const event = await seedEvent({ startInDays: -2 });
        await expect(WeekendService.upsertStatus(buyer, { statusType: 'going_to_event', eventId: String(event._id) })).rejects.toMatchObject({ statusCode: 400 });
      });

      it('rejects a cancelled event even if still upcoming', async () => {
        const buyer = await seedBuyer('u_gte_cancelled');
        const event = await seedEvent({ startInDays: 3, status: EventStatus.CANCELLED });
        await expect(WeekendService.upsertStatus(buyer, { statusType: 'going_to_event', eventId: String(event._id) })).rejects.toMatchObject({ statusCode: 400 });
      });

      it('accepts an upcoming, non-cancelled event and ties activeUntil to the event end time', async () => {
        const buyer = await seedBuyer('u_gte_ok');
        const event = await seedEvent({ startInDays: 3 });
        const dto = await WeekendService.upsertStatus(buyer, { statusType: 'going_to_event', eventId: String(event._id) });
        expect(dto.event?.id).toBe(String(event._id));

        const doc = await WeekendStatus.findOne({ buyerId: buyer._id });
        expect(doc!.activeUntil.getTime()).toBe(event.endTime.getTime());
      });
    });

    it('upserts into the single existing row rather than creating a second one', async () => {
      const buyer = await seedBuyer('u_upsert_once');
      await WeekendService.upsertStatus(buyer, { statusType: 'bored' });
      await WeekendService.upsertStatus(buyer, { statusType: 'staying_in' });
      expect(await WeekendStatus.countDocuments({ buyerId: buyer._id })).toBe(1);
      const doc = await WeekendStatus.findOne({ buyerId: buyer._id });
      expect(doc!.statusType).toBe('staying_in');
    });

    it('clears a stale eventId when switching away from going_to_event', async () => {
      const buyer = await seedBuyer('u_switch_away');
      const event = await seedEvent({ startInDays: 3 });
      await WeekendService.upsertStatus(buyer, { statusType: 'going_to_event', eventId: String(event._id) });
      await WeekendService.upsertStatus(buyer, { statusType: 'bored' });
      const doc = await WeekendStatus.findOne({ buyerId: buyer._id });
      expect(doc!.eventId).toBeUndefined();
    });

    describe('media (My Weekend form\'s "Add photo or video")', () => {
      const OLD_ENV = process.env;
      beforeEach(() => { process.env = { ...OLD_ENV, UPDATES_R2_PUBLIC_URL: 'https://cdn.carrottickets.com' }; });
      afterEach(() => { process.env = OLD_ENV; });

      it('rejects a media url that was not issued by presignMediaUpload', async () => {
        const buyer = await seedBuyer('u_media_bad_url');
        await expect(
          WeekendService.upsertStatus(buyer, { statusType: 'bored', media: { url: 'https://evil.example.com/x.jpg' } })
        ).rejects.toMatchObject({ statusCode: 400 });
      });

      it('accepts a media url on the configured R2 public base and persists it', async () => {
        const buyer = await seedBuyer('u_media_ok');
        const dto = await WeekendService.upsertStatus(buyer, {
          statusType: 'bored',
          media: { url: 'https://cdn.carrottickets.com/updates/raw/abc.jpg', width: 800, height: 600 },
        });
        expect(dto.media).toEqual({ url: 'https://cdn.carrottickets.com/updates/raw/abc.jpg', width: 800, height: 600 });
      });

      it('leaves an existing attachment untouched when media is omitted', async () => {
        const buyer = await seedBuyer('u_media_untouched');
        await WeekendService.upsertStatus(buyer, { statusType: 'bored', media: { url: 'https://cdn.carrottickets.com/updates/raw/keep.jpg' } });
        const dto = await WeekendService.upsertStatus(buyer, { statusType: 'staying_in' });
        expect(dto.media?.url).toBe('https://cdn.carrottickets.com/updates/raw/keep.jpg');
      });

      it('removes the attachment when media is explicitly null', async () => {
        const buyer = await seedBuyer('u_media_remove');
        await WeekendService.upsertStatus(buyer, { statusType: 'bored', media: { url: 'https://cdn.carrottickets.com/updates/raw/gone.jpg' } });
        const dto = await WeekendService.upsertStatus(buyer, { statusType: 'bored', media: null });
        expect(dto.media).toBeNull();
      });
    });
  });

  describe('presignMediaUpload', () => {
    const OLD_ENV = process.env;
    beforeEach(() => {
      process.env = {
        ...OLD_ENV,
        UPDATES_R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
        UPDATES_R2_ACCESS_KEY_ID: 'test-key',
        UPDATES_R2_SECRET_ACCESS_KEY: 'test-secret',
        UPDATES_R2_BUCKET_NAME: 'updates-test',
        UPDATES_R2_PUBLIC_URL: 'https://cdn.carrottickets.com',
      };
    });
    afterEach(() => { process.env = OLD_ENV; });

    it('rejects an unsupported content type', async () => {
      await expect(WeekendService.presignMediaUpload('video/mp4', presignBuyer)).rejects.toMatchObject({ statusCode: 400 });
      await expect(WeekendService.presignMediaUpload('application/pdf', presignBuyer)).rejects.toMatchObject({ statusCode: 400 });
    });

    it('returns a presigned upload url and a matching public url for an allowed image type', async () => {
      const { uploadUrl, publicUrl } = await WeekendService.presignMediaUpload('image/jpeg', presignBuyer);
      expect(uploadUrl).toContain('r2.cloudflarestorage.com/updates/raw/');
      expect(publicUrl).toContain('https://cdn.carrottickets.com/updates/raw/');
    });
  });

  describe('getForViewer', () => {
    it('throws 404 for an unknown username', async () => {
      await expect(WeekendService.getForViewer(null, 'nobody_here')).rejects.toMatchObject({ statusCode: 404 });
    });

    it('returns hasStatus:false when the owner has no active status', async () => {
      const owner = await seedBuyer('u_no_status');
      const result = await WeekendService.getForViewer(null, owner.username!);
      expect(result).toEqual({ username: owner.username, hasStatus: false, status: null });
    });

    it('hides a status from a blocked viewer either direction, even for a public audience', async () => {
      const owner = await seedBuyer('u_blk_owner');
      const viewer = await seedBuyer('u_blk_viewer');
      await WeekendService.upsertStatus(owner, { statusType: 'bored', audience: 'public' });

      await BlockService.block(owner, String(viewer._id));
      let result = await WeekendService.getForViewer(viewer, owner.username!);
      expect(result.hasStatus).toBe(false);

      await BlockService.unblock(owner, String(viewer._id));
      await BlockService.block(viewer, String(owner._id));
      result = await WeekendService.getForViewer(viewer, owner.username!);
      expect(result.hasStatus).toBe(false);
    });

    it('gates an only_me status from every other viewer, including a signed-out one', async () => {
      const owner = await seedBuyer('u_only_me');
      const viewer = await seedBuyer('u_only_me_viewer');
      await WeekendService.upsertStatus(owner, { statusType: 'bored', audience: 'only_me' });

      expect((await WeekendService.getForViewer(null, owner.username!)).hasStatus).toBe(false);
      expect((await WeekendService.getForViewer(viewer, owner.username!)).hasStatus).toBe(false);
    });

    it('gates a followers-only status to followers of the owner', async () => {
      const owner = await seedBuyer('u_followers_owner');
      const follower = await seedBuyer('u_followers_yes');
      const stranger = await seedBuyer('u_followers_no');
      await WeekendService.upsertStatus(owner, { statusType: 'bored', audience: 'followers' });
      await FollowService.follow(follower, 'buyer', String(owner._id));

      expect((await WeekendService.getForViewer(stranger, owner.username!)).hasStatus).toBe(false);
      expect((await WeekendService.getForViewer(null, owner.username!)).hasStatus).toBe(false);
      const result = await WeekendService.getForViewer(follower, owner.username!);
      expect(result.hasStatus).toBe(true);
    });

    it('gates a selected-people status to the ids on the status', async () => {
      const owner = await seedBuyer('u_selected_owner');
      const chosen = await seedBuyer('u_selected_yes');
      const notChosen = await seedBuyer('u_selected_no');
      await WeekendService.upsertStatus(owner, { statusType: 'bored', audience: 'selected', selectedViewerIds: [String(chosen._id)] });

      expect((await WeekendService.getForViewer(notChosen, owner.username!)).hasStatus).toBe(false);
      expect((await WeekendService.getForViewer(chosen, owner.username!)).hasStatus).toBe(true);
    });

    it('lets the owner see their own status regardless of audience', async () => {
      const owner = await seedBuyer('u_own_bypass');
      await WeekendService.upsertStatus(owner, { statusType: 'bored', audience: 'only_me' });
      const result = await WeekendService.getForViewer(owner, owner.username!);
      expect(result.hasStatus).toBe(true);
      expect(result.status?.audience).toBe('only_me');
    });
  });

  describe('feed ranking (getWhoHasPlansCards / getLookingForPlansCards)', () => {
    const oldBase = process.env['UPDATES_R2_PUBLIC_URL'];
    beforeEach(() => { process.env['UPDATES_R2_PUBLIC_URL'] = 'https://cdn.carrottickets.com'; });
    afterEach(() => { if (oldBase === undefined) delete process.env['UPDATES_R2_PUBLIC_URL']; else process.env['UPDATES_R2_PUBLIC_URL'] = oldBase; });
    it('prepends the viewer\'s own active status first, flagged isOwner, in "Who Has Plans"', async () => {
      const viewer = await seedBuyer('u_feed_self');
      const other = await seedBuyer('u_feed_self_other');
      await WeekendService.upsertStatus(other, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      await WeekendService.upsertStatus(viewer, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      const cards = await WeekendService.getWhoHasPlansCards(viewer, 10, []);
      expect(cards[0]?.user.id).toBe(String(viewer._id));
      expect(cards[0]?.isOwner).toBe(true);
      expect(cards.filter((c) => c.user.id === String(viewer._id))).toHaveLength(1);
      expect(cards.find((c) => c.user.id === String(other._id))?.isOwner).toBe(false);
    });

    it('does not re-prepend the viewer\'s own card on a loadMore continuation (non-empty excludeIds)', async () => {
      const viewer = await seedBuyer('u_feed_self_lm');
      await WeekendService.upsertStatus(viewer, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      const cards = await WeekendService.getWhoHasPlansCards(viewer, 10, ['507f1f77bcf86cd799439011']);
      expect(cards.find((c) => c.user.id === String(viewer._id))).toBeUndefined();
    });

    it('shows the owner\'s own card in "Who Has Plans" even when their status type belongs to the "Looking for Plans" bucket', async () => {
      const viewer = await seedBuyer('u_feed_self_lfp_type');
      await WeekendService.upsertStatus(viewer, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'bored', audience: 'public' });
      const cards = await WeekendService.getWhoHasPlansCards(viewer, 10, []);
      expect(cards[0]?.user.id).toBe(String(viewer._id));
      expect(cards[0]?.isOwner).toBe(true);
    });

    it('excludes candidates blocked in either direction', async () => {
      const viewer = await seedBuyer('u_feed_viewer_blk');
      const blockedByMe = await seedBuyer('u_feed_i_blocked');
      const blockedMe = await seedBuyer('u_feed_blocked_me');
      const visible = await seedBuyer('u_feed_visible');
      await WeekendService.upsertStatus(blockedByMe, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      await WeekendService.upsertStatus(blockedMe, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      await WeekendService.upsertStatus(visible, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      await BlockService.block(viewer, String(blockedByMe._id));
      await BlockService.block(blockedMe, String(viewer._id));

      const cards = await WeekendService.getWhoHasPlansCards(viewer, 10, []);
      const ids = cards.map((c) => c.user.id);
      expect(ids).not.toContain(String(blockedByMe._id));
      expect(ids).not.toContain(String(blockedMe._id));
      expect(ids).toContain(String(visible._id));
    });

    it('respects the audience $or clause: followers-only only shows to followers, selected only to chosen viewers', async () => {
      const viewer = await seedBuyer('u_feed_aud_viewer');
      const followedPoster = await seedBuyer('u_feed_aud_followers');
      const unrelatedPoster = await seedBuyer('u_feed_aud_unrel');
      const selectedPoster = await seedBuyer('u_feed_aud_selected');

      await WeekendService.upsertStatus(followedPoster, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'followers' });
      await WeekendService.upsertStatus(unrelatedPoster, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'followers' });
      await WeekendService.upsertStatus(selectedPoster, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'selected', selectedViewerIds: [String(viewer._id)] });
      await FollowService.follow(viewer, 'buyer', String(followedPoster._id));

      const cards = await WeekendService.getWhoHasPlansCards(viewer, 10, []);
      const ids = cards.map((c) => c.user.id);
      expect(ids).toContain(String(followedPoster._id));
      expect(ids).toContain(String(selectedPoster._id));
      expect(ids).not.toContain(String(unrelatedPoster._id));
    });

    it('only_me statuses never appear in either feed rail', async () => {
      const viewer = await seedBuyer('u_feed_only_me_vw');
      const owner = await seedBuyer('u_feed_only_me_owner');
      await WeekendService.upsertStatus(owner, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'only_me' });
      const cards = await WeekendService.getWhoHasPlansCards(viewer, 10, []);
      expect(cards.map((c) => c.user.id)).not.toContain(String(owner._id));
    });

    it('ranks followed candidates ahead of everyone else', async () => {
      const viewer = await seedBuyer('u_feed_tier_viewer');
      const followed1 = await seedBuyer('u_feed_tier_f1');
      const followed2 = await seedBuyer('u_feed_tier_f2');
      const other1 = await seedBuyer('u_feed_tier_o1');
      const other2 = await seedBuyer('u_feed_tier_o2');
      for (const b of [followed1, followed2, other1, other2]) {
        await WeekendService.upsertStatus(b, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      }
      await FollowService.follow(viewer, 'buyer', String(followed1._id));
      await FollowService.follow(viewer, 'buyer', String(followed2._id));

      const cards = await WeekendService.getWhoHasPlansCards(viewer, 10, []);
      const ids = cards.map((c) => c.user.id);
      const followedIndexes = [ids.indexOf(String(followed1._id)), ids.indexOf(String(followed2._id))];
      const otherIndexes = [ids.indexOf(String(other1._id)), ids.indexOf(String(other2._id))];
      expect(Math.max(...followedIndexes)).toBeLessThan(Math.min(...otherIndexes));
    });

    it('keeps "who has plans" and "looking for plans" status types in separate rails', async () => {
      const viewer = await seedBuyer('u_feed_sep_viewer');
      const hasPlans = await seedBuyer('u_feed_sep_has');
      const lookingForPlans = await seedBuyer('u_feed_sep_look');
      await WeekendService.upsertStatus(hasPlans, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      await WeekendService.upsertStatus(lookingForPlans, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'bored', audience: 'public' });

      const hasPlansCards = await WeekendService.getWhoHasPlansCards(viewer, 10, []);
      expect(hasPlansCards.map((c) => c.user.id)).toContain(String(hasPlans._id));
      expect(hasPlansCards.map((c) => c.user.id)).not.toContain(String(lookingForPlans._id));

      const lookingForPlansCards = await WeekendService.getLookingForPlansCards(viewer, 10, []);
      expect(lookingForPlansCards.map((c) => c.user.id)).toContain(String(lookingForPlans._id));
      expect(lookingForPlansCards.map((c) => c.user.id)).not.toContain(String(hasPlans._id));
    });
  });

  describe('media-less Looking for Plans access', () => {
    it.each(['bored', 'feel_like_going_out', 'looking_for_plans'] as const)(
      'keeps listed %s cards accessible through shared detail and engagement checks', async (statusType) => {
        const owner = await seedBuyer('looking_owner');
        const viewer = await seedBuyer('looking_viewer');
        const status = await WeekendService.upsertStatus(owner, { statusType, audience: 'public' });
        const cards = await WeekendService.getLookingForPlansCards(viewer, 10, []);
        expect(cards.map((card) => card.id)).toContain(status.id);
        expect((await WeekendService.getCard(status.id, null)).id).toBe(status.id);
        expect(String((await WeekendService.visiblePlan(status.id, String(viewer._id)))._id)).toBe(status.id);
        expect((await WeekendService.getWhoHasPlansCards(viewer, 10, [])).map((card) => card.id)).not.toContain(status.id);
        await BlockService.block(owner, String(viewer._id));
        await expect(WeekendService.visiblePlan(status.id, String(viewer._id))).rejects.toMatchObject({ statusCode: 404 });
      },
    );
  });

  describe('getWhoHasPlansPage (See All)', () => {
    const oldBase = process.env['UPDATES_R2_PUBLIC_URL'];
    beforeEach(() => { process.env['UPDATES_R2_PUBLIC_URL'] = 'https://cdn.carrottickets.com'; });
    afterEach(() => { if (oldBase === undefined) delete process.env['UPDATES_R2_PUBLIC_URL']; else process.env['UPDATES_R2_PUBLIC_URL'] = oldBase; });
    it('pages through every eligible status without duplicates or gaps, in stable updatedAt order', async () => {
      const viewer = await seedBuyer('u_seeall_viewer');
      const posters = [];
      for (let i = 0; i < 5; i += 1) {
        const poster = await seedBuyer(`u_seeall_${i}`);
        await WeekendService.upsertStatus(poster, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
        posters.push(poster);
      }

      const page1 = await WeekendService.getWhoHasPlansPage(viewer, null, 2);
      expect(page1.cards).toHaveLength(2);
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await WeekendService.getWhoHasPlansPage(viewer, page1.nextCursor, 2);
      expect(page2.cards).toHaveLength(2);
      expect(page2.nextCursor).not.toBeNull();

      const page3 = await WeekendService.getWhoHasPlansPage(viewer, page2.nextCursor, 2);
      expect(page3.cards).toHaveLength(1);
      expect(page3.nextCursor).toBeNull();

      const allIds = [...page1.cards, ...page2.cards, ...page3.cards].map((c) => c.user.id);
      expect(new Set(allIds).size).toBe(5);
      expect(allIds.sort()).toEqual(posters.map((p) => String(p._id)).sort());
    });

    it('prepends the viewer\'s own status first (only on the first page), excludes blocked users, and never mixes in "looking for plans" statuses', async () => {
      const viewer = await seedBuyer('u_seeall_self');
      const blocked = await seedBuyer('u_seeall_blocked');
      const lookingForPlans = await seedBuyer('u_seeall_lfp');
      const other1 = await seedBuyer('u_seeall_other1');
      const other2 = await seedBuyer('u_seeall_other2');
      await WeekendService.upsertStatus(viewer, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      await WeekendService.upsertStatus(blocked, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      await WeekendService.upsertStatus(lookingForPlans, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'bored', audience: 'public' });
      await WeekendService.upsertStatus(other1, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      await WeekendService.upsertStatus(other2, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      await BlockService.block(viewer, String(blocked._id));

      const page1 = await WeekendService.getWhoHasPlansPage(viewer, null, 1);
      expect(page1.cards[0]?.user.id).toBe(String(viewer._id));
      expect(page1.cards[0]?.isOwner).toBe(true);
      expect(page1.nextCursor).not.toBeNull();

      // A later page (real cursor from page1) must not re-prepend the owner's card.
      const page2 = await WeekendService.getWhoHasPlansPage(viewer, page1.nextCursor, 10);
      const page2Ids = page2.cards.map((c) => c.user.id);
      expect(page2.cards.find((c) => c.user.id === String(viewer._id))).toBeUndefined();
      expect(page2Ids).not.toContain(String(blocked._id));
      expect(page2Ids).not.toContain(String(lookingForPlans._id));

      // Together, page1's non-owner slice and page2 cover both eligible others exactly once.
      const nonOwnerPage1Ids = page1.cards.slice(1).map((c) => c.user.id);
      expect([...nonOwnerPage1Ids, ...page2Ids].sort()).toEqual([String(other1._id), String(other2._id)].sort());
    });

    it('respects the audience clause for a signed-out viewer (public only)', async () => {
      const publicPoster = await seedBuyer('u_seeall_pub');
      const followersPoster = await seedBuyer('u_seeall_fol');
      await WeekendService.upsertStatus(publicPoster, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'public' });
      await WeekendService.upsertStatus(followersPoster, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'have_plans', audience: 'followers' });

      const { cards } = await WeekendService.getWhoHasPlansPage(null, null, 10);
      const ids = cards.map((c) => c.user.id);
      expect(ids).toContain(String(publicPoster._id));
      expect(ids).not.toContain(String(followersPoster._id));
    });
  });


  describe('plans needing media', () => {
    const oldBase = process.env['UPDATES_R2_PUBLIC_URL'];
    beforeEach(() => { process.env['UPDATES_R2_PUBLIC_URL'] = 'https://cdn.carrottickets.com'; });
    afterEach(() => { if (oldBase === undefined) delete process.env['UPDATES_R2_PUBLIC_URL']; else process.env['UPDATES_R2_PUBLIC_URL'] = oldBase; });

    it('hides legacy text plans from owners and visitors, then restores after adding media', async () => {
      const owner = await seedBuyer('needs_media');
      const visitor = await seedBuyer('visitor_media');
      const status = await WeekendService.upsertStatus(owner, { statusType: 'have_plans' });
      for (const viewer of [owner, visitor, null]) {
        expect(await WeekendService.getWhoHasPlansCards(viewer, 10, [])).toEqual([]);
        expect((await WeekendService.getWhoHasPlansPage(viewer, null, 10)).cards).toEqual([]);
      }
      await expect(WeekendService.getCard(status.id, String(owner._id))).rejects.toMatchObject({ statusCode: 404 });
      await expect(WeekendService.getCard(status.id, null)).rejects.toMatchObject({ statusCode: 404 });
      expect((await WeekendService.getOwnPlansNeedingMedia(owner)).map(c => c.id)).toEqual([status.id]);
      expect(await WeekendService.getOwnPlansNeedingMedia(visitor)).toEqual([]);
      await WeekendService.upsertStatus(owner, { statusType: 'have_plans', media: { url: 'https://cdn.carrottickets.com/upload.jpg' } });
      expect(await WeekendService.getOwnPlansNeedingMedia(owner)).toEqual([]);
      expect((await WeekendService.getWhoHasPlansPage(visitor, null, 10)).cards.map(c => c.id)).toEqual([status.id]);
      await WeekendService.upsertStatus(owner, { statusType: 'have_plans', media: null });
      expect((await WeekendService.getWhoHasPlansPage(visitor, null, 10)).cards).toEqual([]);
    });

    it('filters media-less rows before pagination, accepts videos, and repairs only the selected plan', async () => {
      const owner = await seedBuyer('old_plans');
      const input = { statusType: 'have_plans', media: PLAN_MEDIA };
      const broken = await WeekendService.createPlan(owner, input);
      const photo = await WeekendService.createPlan(owner, input);
      const video = await WeekendService.createPlan(owner, { ...input, media: [{ url: 'https://cdn.carrottickets.com/clip.mp4', type: 'video' }] });
      await WeekendStatus.updateOne({ _id: broken.id }, { $set: { planMedia: [], updatedAt: new Date(Date.now() + 1000) } });
      expect((await WeekendService.getOwnPlansNeedingMedia(owner)).map(c => c.id)).toEqual([broken.id]);
      const first = await WeekendService.getWhoHasPlansPage(null, null, 1);
      const second = await WeekendService.getWhoHasPlansPage(null, first.nextCursor, 1);
      expect(new Set([...first.cards, ...second.cards].map(c => c.id))).toEqual(new Set([photo.id, video.id]));
      expect(second.nextCursor).toBeNull();
      await expect(WeekendService.updatePlan(owner, broken.id, { statusType: 'have_plans', media: [] })).rejects.toMatchObject({ statusCode: 400 });
      expect((await WeekendService.getOwnPlansNeedingMedia(owner))).toHaveLength(1);
      await WeekendService.updatePlan(owner, broken.id, input);
      expect(await WeekendService.getOwnPlansNeedingMedia(owner)).toEqual([]);
      expect((await WeekendService.getWhoHasPlansCards(null, 10, [])).map(c => c.id)).toContain(broken.id);
    });
  });

  describe('createRequest', () => {
    it('rejects an invalid kind', async () => {
      const sender = await seedBuyer('u_req_invalid_kind');
      const recipient = await seedBuyer('u_req_invalid_kind_r');
      await expect(WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'not_a_real_kind' })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects requesting yourself', async () => {
      const sender = await seedBuyer('u_req_self');
      await expect(WeekendService.createRequest(sender, { recipientId: String(sender._id), kind: 'request_to_meet' })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects an unknown recipient', async () => {
      const sender = await seedBuyer('u_req_unknown');
      await expect(
        WeekendService.createRequest(sender, { recipientId: String(new mongoose.Types.ObjectId()), kind: 'request_to_meet' })
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('blocks a request between blocked users, either direction', async () => {
      const sender = await seedBuyer('u_req_blk_sender');
      const recipient = await seedBuyer('u_req_blk_recipient');
      await BlockService.block(sender, String(recipient._id));
      await expect(WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' })).rejects.toMatchObject({ statusCode: 403 });

      const sender2 = await seedBuyer('u_req_blk_sender2');
      const recipient2 = await seedBuyer('u_req_blk_recipient2');
      await BlockService.block(recipient2, String(sender2._id));
      await expect(WeekendService.createRequest(sender2, { recipientId: String(recipient2._id), kind: 'request_to_meet' })).rejects.toMatchObject({ statusCode: 403 });
    });

    it('requires an event for kinds that need one', async () => {
      const sender = await seedBuyer('u_req_needs_event');
      const recipient = await seedBuyer('u_req_needs_event_r');
      await expect(WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'invite_to_event' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'buy_ticket' })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('does not require an event for kinds that do not need one', async () => {
      const sender = await seedBuyer('u_req_no_evt');
      const recipient = await seedBuyer('u_req_no_evt_r');
      const result = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' });
      expect(result.status).toBe('pending');
    });

    it('rejects a missing or already-ended event for an event-required kind', async () => {
      const sender = await seedBuyer('u_req_bad_event');
      const recipient = await seedBuyer('u_req_bad_event_r');
      await expect(
        WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'invite_to_event', eventId: String(new mongoose.Types.ObjectId()) })
      ).rejects.toMatchObject({ statusCode: 404 });

      const ended = await seedEvent({ startInDays: -1 });
      await expect(
        WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'invite_to_event', eventId: String(ended._id) })
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('is idempotent: an identical still-pending request returns the same row instead of duplicating', async () => {
      const sender = await seedBuyer('u_req_dupe_sender');
      const recipient = await seedBuyer('u_req_dupe_recipient');
      const first = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet', message: 'hey' });
      const second = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet', message: 'again' });
      expect(second.id).toBe(first.id);
      expect(await WeekendRequest.countDocuments({ senderId: sender._id, recipientId: recipient._id, kind: 'request_to_meet' })).toBe(1);
    });

    it('allows a new request once the prior one is no longer pending', async () => {
      const sender = await seedBuyer('u_req_reopen_sender');
      const recipient = await seedBuyer('u_req_reopen_r');
      const first = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' });
      await WeekendService.cancelRequest(sender, first.id);
      const second = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' });
      expect(second.id).not.toBe(first.id);
    });
  });

  describe('respondToRequest', () => {
    it('rejects a response from anyone but the recipient', async () => {
      const sender = await seedBuyer('u_resp_sender');
      const recipient = await seedBuyer('u_resp_recipient');
      const outsider = await seedBuyer('u_resp_outsider');
      const { id } = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' });
      await expect(WeekendService.respondToRequest(outsider, id, true)).rejects.toMatchObject({ statusCode: 403 });
      await expect(WeekendService.respondToRequest(sender, id, true)).rejects.toMatchObject({ statusCode: 403 });
    });

    it('accepts a pending request and flips its status', async () => {
      const sender = await seedBuyer('u_resp_accept_sender');
      const recipient = await seedBuyer('u_resp_accept_r');
      const { id } = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' });
      await WeekendService.respondToRequest(recipient, id, true);
      const row = await WeekendRequest.findById(id);
      expect(row!.status).toBe('accepted');
      expect(row!.respondedAt).toBeTruthy();
    });

    it('declines a pending request and flips its status', async () => {
      const sender = await seedBuyer('u_resp_decline_s');
      const recipient = await seedBuyer('u_resp_decline_r');
      const { id } = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' });
      await WeekendService.respondToRequest(recipient, id, false);
      const row = await WeekendRequest.findById(id);
      expect(row!.status).toBe('declined');
    });

    it('rejects responding to a request that is no longer pending', async () => {
      const sender = await seedBuyer('u_resp_twice_sender');
      const recipient = await seedBuyer('u_resp_twice_r');
      const { id } = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' });
      await WeekendService.respondToRequest(recipient, id, true);
      await expect(WeekendService.respondToRequest(recipient, id, false)).rejects.toMatchObject({ statusCode: 409 });
    });

    it('rejects an unknown request id', async () => {
      const recipient = await seedBuyer('u_resp_unknown');
      await expect(WeekendService.respondToRequest(recipient, String(new mongoose.Types.ObjectId()), true)).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe('cancelRequest', () => {
    it('rejects a cancel from anyone but the sender', async () => {
      const sender = await seedBuyer('u_cancel_sender');
      const recipient = await seedBuyer('u_cancel_recipient');
      const { id } = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' });
      await expect(WeekendService.cancelRequest(recipient, id)).rejects.toMatchObject({ statusCode: 403 });
    });

    it('cancels a pending request', async () => {
      const sender = await seedBuyer('u_cancel_ok_sender');
      const recipient = await seedBuyer('u_cancel_ok_r');
      const { id } = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' });
      await WeekendService.cancelRequest(sender, id);
      const row = await WeekendRequest.findById(id);
      expect(row!.status).toBe('cancelled');
    });

    it('rejects cancelling a request that is no longer pending', async () => {
      const sender = await seedBuyer('u_cancel_twice_s');
      const recipient = await seedBuyer('u_cancel_twice_r');
      const { id } = await WeekendService.createRequest(sender, { recipientId: String(recipient._id), kind: 'request_to_meet' });
      await WeekendService.cancelRequest(sender, id);
      await expect(WeekendService.cancelRequest(sender, id)).rejects.toMatchObject({ statusCode: 409 });
    });
  });

  // "+Add" plan composer — separate `source:'plan_post'` rows, see
  // weekendStatus.model.ts's class doc comment.
  describe('createPlan / getPlan / updatePlan / removePlan', () => {
    const OLD_ENV = process.env;
    beforeEach(() => { process.env = { ...OLD_ENV, UPDATES_R2_PUBLIC_URL: 'https://cdn.carrottickets.com' }; });
    afterEach(() => { process.env = OLD_ENV; });

    it('does not save a plan when video validation fails', async () => {
      const buyer = await seedBuyer('invalid_video');
      jest.mocked(transcode.validateUploadedVideo).mockRejectedValueOnce(new Error('Video must be 1 minute or shorter.'));
      await expect(WeekendService.createPlan(buyer, { statusType: 'have_plans', media: [{ url: 'https://cdn.carrottickets.com/updates/raw/clip.mp4', type: 'video' }] })).rejects.toThrow('Video must be 1 minute or shorter.');
      expect(await WeekendStatus.countDocuments({ buyerId: buyer._id })).toBe(0);
    });

    it('requires media on create and update, preserving the saved plan on failure', async () => {
      const buyer = await seedBuyer('media_required');
      await expect(WeekendService.createPlan(buyer, { statusType: 'have_plans' })).rejects.toMatchObject({ statusCode: 400 });
      const plan = await WeekendService.createPlan(buyer, { statusType: 'have_plans', media: PLAN_MEDIA });
      await expect(WeekendService.updatePlan(buyer, plan.id, { statusType: 'have_plans', media: [] })).rejects.toMatchObject({ statusCode: 400 });
      expect((await WeekendService.getPlan(buyer, plan.id)).media).toHaveLength(1);
    });

    it('shows all profile posts to their owner and public posts to any viewer', async () => {
      const buyer = await seedBuyer('profile_posts');
      const media = [{ url: 'https://cdn.carrottickets.com/plan.mp4', type: 'video' }];
      const plan = await WeekendService.createPlan(buyer, { statusType: 'have_plans', media });
      await WeekendService.createPlan(buyer, { statusType: 'have_plans', media, audience: 'only_me' });
      expect(await WeekendService.getProfilePlans(buyer, buyer.username!)).toHaveLength(2);
      const publicPosts = await WeekendService.getProfilePlans(null, buyer.username!);
      expect(publicPosts.map((p) => p.id)).toEqual([plan.id]);
      expect(publicPosts[0]!.mediaItems[0]!.type).toBe('video');
      expect(publicPosts[0]!.isOwner).toBe(false);
    });

    it('keeps hidden, expired and blocked posts off visitor profiles', async () => {
      const owner = await seedBuyer('profile_privacy');
      const visitor = await seedBuyer('profile_visitor');
      await WeekendService.createPlan(owner, { statusType: 'have_plans', media: PLAN_MEDIA, audience: 'only_me' });
      const publicPlan = await WeekendService.createPlan(owner, { statusType: 'have_plans', media: PLAN_MEDIA });
      const expired = await WeekendService.createPlan(owner, { statusType: 'have_plans', media: PLAN_MEDIA });
      await WeekendStatus.updateOne({ _id: expired.id }, { activeUntil: new Date(0) });
      expect((await WeekendService.getProfilePlans(visitor, owner.username!)).map((p) => p.id)).toEqual([publicPlan.id]);
      await BlockService.block(visitor, String(owner._id));
      expect(await WeekendService.getProfilePlans(visitor, owner.username!)).toEqual([]);
    });

    it('creates a brand-new plan on every call — never upserts, and never touches the profile-widget row', async () => {
      const buyer = await seedBuyer('u_plan_multi');
      await WeekendService.upsertStatus(buyer, { statusType: 'staying_in' });
      const first = await WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'have_plans', audience: 'public' });
      const second = await WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'bored', audience: 'public' });
      expect(first.id).not.toBe(second.id);
      expect(await WeekendStatus.countDocuments({ buyerId: buyer._id })).toBe(3); // 1 profile_widget + 2 plan_post
      const widget = await WeekendService.getOwnStatus(buyer);
      expect(widget?.statusType).toBe('staying_in'); // untouched by either createPlan call
    });

    it('rejects an invalid status / missing custom message / bad selected-people audience, same rules as upsertStatus', async () => {
      const buyer = await seedBuyer('u_plan_validate');
      await expect(WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'not_real' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'custom' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'bored', audience: 'selected', selectedViewerIds: [] })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('persists an ordered media array and returns it in cover-first order', async () => {
      const buyer = await seedBuyer('u_plan_media');
      const plan = await WeekendService.createPlan(buyer, {
        statusType: 'have_plans',
        media: [
          { url: 'https://cdn.carrottickets.com/updates/raw/cover.jpg', type: 'image' },
          { url: 'https://cdn.carrottickets.com/updates/raw/clip.mp4', type: 'video' },
        ],
      });
      expect(plan.media).toHaveLength(2);
      expect(plan.media[0]?.url).toContain('cover.jpg');
      expect(plan.media[0]?.type).toBe('image');
      expect(plan.media[1]?.type).toBe('video');
      expect(plan.media[0]?.id).toBeTruthy();
    });

    it('rejects a media url that was not issued by the plan media presign endpoint', async () => {
      const buyer = await seedBuyer('u_plan_media_bad');
      await expect(
        WeekendService.createPlan(buyer, { statusType: 'bored', media: [{ url: 'https://evil.example.com/x.jpg', type: 'image' }] })
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects more than the max allowed media items', async () => {
      const buyer = await seedBuyer('u_plan_media_max');
      const media = Array.from({ length: 11 }, (_, i) => ({ url: `https://cdn.carrottickets.com/updates/raw/${i}.jpg`, type: 'image' }));
      await expect(WeekendService.createPlan(buyer, { statusType: 'bored', media })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('is idempotent on a repeated clientRequestId (double-click / retried request never duplicates)', async () => {
      const buyer = await seedBuyer('u_plan_idempotent');
      const first = await WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'have_plans', clientRequestId: 'dup-token-1' });
      const second = await WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'have_plans', clientRequestId: 'dup-token-1' });
      expect(second.id).toBe(first.id);
      expect(await WeekendStatus.countDocuments({ buyerId: buyer._id, source: 'plan_post' })).toBe(1);
    });

    it('lets two different plans reuse the same clientRequestId across different buyers', async () => {
      const a = await seedBuyer('u_plan_idem_a');
      const b = await seedBuyer('u_plan_idem_b');
      const planA = await WeekendService.createPlan(a, { media: PLAN_MEDIA, statusType: 'have_plans', clientRequestId: 'shared-token' });
      const planB = await WeekendService.createPlan(b, { media: PLAN_MEDIA, statusType: 'have_plans', clientRequestId: 'shared-token' });
      expect(planA.id).not.toBe(planB.id);
    });

    it('getPlan returns the exact plan by id, including selectedViewers, and 404s for another buyer\'s plan', async () => {
      const buyer = await seedBuyer('u_plan_get');
      const person = await seedBuyer('u_plan_get_person');
      const stranger = await seedBuyer('u_plan_get_stranger');
      const plan = await WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'bored', audience: 'selected', selectedViewerIds: [String(person._id)] });
      const fetched = await WeekendService.getPlan(buyer, plan.id);
      expect(fetched.selectedViewers.map((p) => p.id)).toEqual([String(person._id)]);
      await expect(WeekendService.getPlan(stranger, plan.id)).rejects.toMatchObject({ statusCode: 404 });
    });

    it('updatePlan edits only the targeted plan, leaving the buyer\'s other plans and profile-widget row untouched', async () => {
      const buyer = await seedBuyer('u_plan_update');
      await WeekendService.upsertStatus(buyer, { statusType: 'staying_in' });
      const planA = await WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'have_plans', message: 'Plan A' });
      const planB = await WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'bored' });
      const updated = await WeekendService.updatePlan(buyer, planA.id, { media: PLAN_MEDIA, statusType: 'custom', message: 'Updated plan A' });
      expect(updated.statusType).toBe('custom');
      expect(updated.message).toBe('Updated plan A');
      const untouchedB = await WeekendService.getPlan(buyer, planB.id);
      expect(untouchedB.statusType).toBe('bored');
      const widget = await WeekendService.getOwnStatus(buyer);
      expect(widget?.statusType).toBe('staying_in');
    });

    it('updatePlan 404s when editing another buyer\'s plan', async () => {
      const owner = await seedBuyer('u_plan_update_owner');
      const stranger = await seedBuyer('u_plan_upd_stranger');
      const plan = await WeekendService.createPlan(owner, { media: PLAN_MEDIA, statusType: 'have_plans' });
      await expect(WeekendService.updatePlan(stranger, plan.id, { media: PLAN_MEDIA, statusType: 'bored' })).rejects.toMatchObject({ statusCode: 404 });
    });

    it('removePlan deletes only the targeted plan', async () => {
      const buyer = await seedBuyer('u_plan_remove');
      const planA = await WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'have_plans' });
      const planB = await WeekendService.createPlan(buyer, { media: PLAN_MEDIA, statusType: 'bored' });
      await WeekendService.removePlan(buyer, planA.id);
      await expect(WeekendService.getPlan(buyer, planA.id)).rejects.toMatchObject({ statusCode: 404 });
      expect(await WeekendService.getPlan(buyer, planB.id)).toBeTruthy();
    });

    it('removePlan 404s when removing another buyer\'s plan (and does not delete it)', async () => {
      const owner = await seedBuyer('u_plan_remove_owner');
      const stranger = await seedBuyer('u_plan_rm_stranger');
      const plan = await WeekendService.createPlan(owner, { media: PLAN_MEDIA, statusType: 'have_plans' });
      await expect(WeekendService.removePlan(stranger, plan.id)).rejects.toMatchObject({ statusCode: 404 });
      expect(await WeekendService.getPlan(owner, plan.id)).toBeTruthy();
    });
  });

  describe('presignPlanMediaUpload', () => {
    const OLD_ENV = process.env;
    beforeEach(() => {
      process.env = {
        ...OLD_ENV,
        UPDATES_R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
        UPDATES_R2_ACCESS_KEY_ID: 'test-key',
        UPDATES_R2_SECRET_ACCESS_KEY: 'test-secret',
        UPDATES_R2_BUCKET_NAME: 'updates-test',
        UPDATES_R2_PUBLIC_URL: 'https://cdn.carrottickets.com',
      };
    });
    afterEach(() => { process.env = OLD_ENV; });

    it('accepts image AND video content types (unlike the profile-widget presignMediaUpload)', async () => {
      const image = await WeekendService.presignPlanMediaUpload('image/jpeg', presignBuyer);
      expect(image.type).toBe('image');
      const video = await WeekendService.presignPlanMediaUpload('video/mp4', presignBuyer);
      expect(video.type).toBe('video');
      expect(video.uploadUrl).toContain('r2.cloudflarestorage.com/updates/raw/');
    });

    it('rejects an unsupported content type', async () => {
      await expect(WeekendService.presignPlanMediaUpload('application/pdf', presignBuyer)).rejects.toMatchObject({ statusCode: 400 });
    });
  });

  describe('multiple plans on the Home feed', () => {
    const OLD_ENV = process.env;
    beforeEach(() => { process.env = { ...OLD_ENV, UPDATES_R2_PUBLIC_URL: 'https://cdn.carrottickets.com' }; });
    afterEach(() => { process.env = OLD_ENV; });

    it('prepends ALL of the viewer\'s own active plans (plus their profile-widget status), newest first, none hidden or replaced', async () => {
      const viewer = await seedBuyer('u_multi_feed_viewer');
      await WeekendService.upsertStatus(viewer, { media: { url: 'https://cdn.carrottickets.com/plan.jpg' }, statusType: 'staying_in', audience: 'public' });
      const older = await WeekendService.createPlan(viewer, { media: PLAN_MEDIA, statusType: 'have_plans', audience: 'public' });
      await new Promise((r) => setTimeout(r, 5));
      const newer = await WeekendService.createPlan(viewer, { media: PLAN_MEDIA, statusType: 'bored', audience: 'public' });

      const cards = await WeekendService.getWhoHasPlansCards(viewer, 10, []);
      const ownCards = cards.filter((c) => c.user.id === String(viewer._id));
      expect(ownCards).toHaveLength(3);
      expect(ownCards[0]?.id).toBe(newer.id); // newest plan first
      expect(ownCards.every((c) => c.isOwner)).toBe(true);
      expect(ownCards.find((c) => c.id === older.id)?.editableAsPlan).toBe(true);
      expect(ownCards.find((c) => c.statusType === 'staying_in')?.editableAsPlan).toBe(false); // profile-widget row, not a plan
    });

    it('a viewed-by-someone-else card is never flagged editableAsPlan', async () => {
      const viewer = await seedBuyer('u_multi_feed_v2');
      const owner = await seedBuyer('u_multi_feed_owner2');
      await WeekendService.createPlan(owner, { media: PLAN_MEDIA, statusType: 'have_plans', audience: 'public' });
      const cards = await WeekendService.getWhoHasPlansCards(viewer, 10, []);
      expect(cards.find((c) => c.user.id === String(owner._id))?.editableAsPlan).toBe(false);
    });

    it('carries every attached media item through to the feed card, cover first', async () => {
      const viewer = await seedBuyer('u_multi_feed_media');
      await WeekendService.createPlan(viewer, {
        statusType: 'have_plans',
        audience: 'public',
        media: [
          { url: 'https://cdn.carrottickets.com/updates/raw/a.jpg', type: 'image' },
          { url: 'https://cdn.carrottickets.com/updates/raw/b.mp4', type: 'video' },
        ],
      });
      const cards = await WeekendService.getWhoHasPlansCards(viewer, 10, []);
      const own = cards.find((c) => c.user.id === String(viewer._id));
      expect(own?.mediaItems).toHaveLength(2);
      expect(own?.mediaItems[0]?.url).toContain('a.jpg');
      expect(own?.mediaItems[1]?.type).toBe('video');
    });
  });
});
