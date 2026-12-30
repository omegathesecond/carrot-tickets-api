import mongoose from 'mongoose';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { Buyer, IBuyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { Follow } from '@models/follow.model';
import { FollowService } from '@services/follow.service';
import { HttpError } from '@utils/httpError.util';

describe('FollowService', () => {
  beforeAll(async () => {
    await connectTestDb();
    await Follow.init(); // unique index must exist before idempotency tests race it
  });
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);

  async function seedBuyer(phone: string): Promise<IBuyer> {
    return Buyer.create({ phone, password: 'secret1', name: `B${phone.slice(-4)}` });
  }

  // add near seedBuyer, still inside describe('FollowService', …)
  let vseq = 0;
  const makeVendor = () => {
    vseq += 1;
    return Vendor.create({
      businessName: `Brand ${vseq}`,
      email: `vendor${vseq}@example.com`,
      phoneNumber: `+2687${8000000 + vseq}`,
      password: 'secret123',
    });
  };

  it('returns entertainer roles in both follower and following lists without a username', async () => {
    const artist = await Buyer.create({ phone: '+26878000003', password: 'secret1', name: 'Artist', accountRole: 'entertainer', performer: { country: 'Eswatini' } });
    const fan = await seedBuyer('+26878000004');
    await Follow.create({ followerType: 'buyer', followerId: artist._id, targetType: 'buyer', targetId: fan._id });
    await Follow.create({ followerType: 'buyer', followerId: fan._id, targetType: 'buyer', targetId: artist._id });
    for (const rows of [
      await FollowService.listFollowers('buyer', String(fan._id), null),
      await FollowService.listFollowing('buyer', String(fan._id), null),
    ]) {
      expect(rows).toEqual([expect.objectContaining({ id: String(artist._id), type: 'buyer', accountRole: 'entertainer', username: null })]);
    }
  });

  it('follow/unfollow a buyer is idempotent and counted', async () => {
    const a = await seedBuyer('+26878000001');
    const b = await seedBuyer('+26878000002');

    await FollowService.follow(a, 'buyer', String(b._id));
    await FollowService.follow(a, 'buyer', String(b._id)); // idempotent

    expect(await FollowService.followerCount('buyer', String(b._id))).toBe(1);
    expect(await FollowService.followingCount(String(a._id))).toBe(1);

    await FollowService.unfollow(a, 'buyer', String(b._id));
    await FollowService.unfollow(a, 'buyer', String(b._id)); // idempotent
    expect(await FollowService.followerCount('buyer', String(b._id))).toBe(0);
  });

  it('mutual buyer-follow = friends', async () => {
    const a = await seedBuyer('+26878000001');
    const b = await seedBuyer('+26878000002');

    await FollowService.follow(a, 'buyer', String(b._id));
    expect(await FollowService.isFriend(String(a._id), String(b._id))).toBe(false);

    await FollowService.follow(b, 'buyer', String(a._id));
    expect(await FollowService.isFriend(String(a._id), String(b._id))).toBe(true);
    expect(await FollowService.friendIds(String(a._id))).toEqual([String(b._id)]);
  });

  it('can follow an organizer (Vendor)', async () => {
    const a = await seedBuyer('+26878000001');
    const vendor = await Vendor.create({
      businessName: 'Piano Republic Events',
      email: 'org@example.com',
      password: 'secret123',
      phoneNumber: '+26878000099',
    });

    await FollowService.follow(a, 'organizer', String(vendor._id));
    expect(await FollowService.followerCount('organizer', String(vendor._id))).toBe(1);
    expect(await FollowService.followingIds(String(a._id), 'organizer')).toEqual([String(vendor._id)]);
  });

  it('rejects self-follow (400) and missing target (404)', async () => {
    const a = await seedBuyer('+26878000001');
    await expect(FollowService.follow(a, 'buyer', String(a._id))).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      FollowService.follow(a, 'buyer', String(new mongoose.Types.ObjectId()))
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      FollowService.follow(a, 'organizer', String(new mongoose.Types.ObjectId()))
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(HttpError).toBeDefined();
  });

  it('a vendor follows a buyer and an organizer; counts + edges are scoped to the vendor', async () => {
    const vendor = await makeVendor();
    const buyer = await seedBuyer('+26878000101');
    const otherVendor = await makeVendor();

    await FollowService.followAsVendor(String(vendor._id), 'buyer', String(buyer._id));
    await FollowService.followAsVendor(String(vendor._id), 'organizer', String(otherVendor._id));

    expect(await FollowService.followingCount(String(vendor._id), 'vendor')).toBe(2);
    expect(await FollowService.followingCount(String(vendor._id), 'buyer')).toBe(0); // no buyer-typed edges for this id
    expect(await FollowService.followingIds(String(vendor._id), 'organizer', 'vendor')).toEqual([String(otherVendor._id)]);

    const edge = await Follow.findOne({ followerType: 'vendor', followerId: vendor._id, targetType: 'buyer' });
    expect(edge).toBeTruthy();
  });

  it('followAsVendor is idempotent and 404s an unknown target', async () => {
    const vendor = await makeVendor();
    const buyer = await seedBuyer('+26878000102');
    await FollowService.followAsVendor(String(vendor._id), 'buyer', String(buyer._id));
    await FollowService.followAsVendor(String(vendor._id), 'buyer', String(buyer._id)); // no throw
    expect(await FollowService.followingCount(String(vendor._id), 'vendor')).toBe(1);

    await expect(
      FollowService.followAsVendor(String(vendor._id), 'buyer', String(new mongoose.Types.ObjectId()))
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('a vendor cannot follow itself', async () => {
    const vendor = await makeVendor();
    await expect(
      FollowService.followAsVendor(String(vendor._id), 'organizer', String(vendor._id))
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('unfollowAsVendor removes only the vendor edge', async () => {
    const vendor = await makeVendor();
    const buyer = await seedBuyer('+26878000103');
    await FollowService.followAsVendor(String(vendor._id), 'buyer', String(buyer._id));
    await FollowService.unfollowAsVendor(String(vendor._id), 'buyer', String(buyer._id));
    expect(await FollowService.followingCount(String(vendor._id), 'vendor')).toBe(0);
  });

  it('followersOfOrganizer returns followers with their type', async () => {
    const brand = await makeVendor();
    const buyerFollower = await seedBuyer('+26878000501');
    const brandFollower = await makeVendor();

    await FollowService.follow(buyerFollower, 'organizer', String(brand._id));       // buyer follows brand
    await FollowService.followAsVendor(String(brandFollower._id), 'organizer', String(brand._id)); // brand follows brand

    const followers = await FollowService.followersOfOrganizer(String(brand._id));
    expect(followers).toHaveLength(2);
    expect(followers).toEqual(expect.arrayContaining([
      { followerType: 'buyer', followerId: String(buyerFollower._id) },
      { followerType: 'vendor', followerId: String(brandFollower._id) },
    ]));
  });

  it('notifies the brand when a buyer follows it', async () => {
    const brand = await makeVendor();
    const buyer = await seedBuyer('+26878000901');
    await FollowService.follow(buyer, 'organizer', String(brand._id));

    const { NotificationService } = await import('@services/notification.service');
    const inbox = await NotificationService.list('vendor', String(brand._id), {});
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]!.type).toBe('follow');
    expect(inbox.items[0]!.body).toMatch(/started following you/);
  });

  it('notifies the brand when another brand follows it', async () => {
    const brand = await makeVendor();
    const follower = await makeVendor();
    await FollowService.followAsVendor(String(follower._id), 'organizer', String(brand._id));

    const { NotificationService } = await import('@services/notification.service');
    const inbox = await NotificationService.list('vendor', String(brand._id), {});
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]!.body).toContain(String(follower.businessName));
  });

  describe('autoFollowOrganizer (ticket purchase → auto-follow)', () => {
    it('follows the organizer for a registered buyer and notifies the brand', async () => {
      const brand = await makeVendor();
      const buyer = await seedBuyer('+26878001001');

      await FollowService.autoFollowOrganizer(String(buyer._id), String(brand._id));

      expect(await FollowService.followerCount('organizer', String(brand._id))).toBe(1);
      expect(await FollowService.followingIds(String(buyer._id), 'organizer')).toEqual([String(brand._id)]);

      const { NotificationService } = await import('@services/notification.service');
      const inbox = await NotificationService.list('vendor', String(brand._id), {});
      expect(inbox.items).toHaveLength(1);
      expect(inbox.items[0]!.type).toBe('follow');
    });

    it('is idempotent across repeated purchases', async () => {
      const brand = await makeVendor();
      const buyer = await seedBuyer('+26878001002');

      await FollowService.autoFollowOrganizer(String(buyer._id), String(brand._id));
      await FollowService.autoFollowOrganizer(String(buyer._id), String(brand._id));

      expect(await FollowService.followerCount('organizer', String(brand._id))).toBe(1);
    });

    it('no-ops for a guest buyer with no buyerId (registered buyers only)', async () => {
      const brand = await makeVendor();

      await FollowService.autoFollowOrganizer(undefined, String(brand._id));
      await FollowService.autoFollowOrganizer('', String(brand._id));

      expect(await FollowService.followerCount('organizer', String(brand._id))).toBe(0);
    });

    it('no-ops for a self-listed event with no organizer brand (no vendorId)', async () => {
      const buyer = await seedBuyer('+26878001003');

      await FollowService.autoFollowOrganizer(String(buyer._id), undefined);
      await FollowService.autoFollowOrganizer(String(buyer._id), '');

      expect(await FollowService.followingCount(String(buyer._id))).toBe(0);
    });

    it('never throws into the purchase path when the organizer is unknown', async () => {
      const buyer = await seedBuyer('+26878001004');
      const ghostVendorId = String(new mongoose.Types.ObjectId());
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      await expect(
        FollowService.autoFollowOrganizer(String(buyer._id), ghostVendorId)
      ).resolves.toBeUndefined();

      expect(await FollowService.followingCount(String(buyer._id))).toBe(0);
      errSpy.mockRestore();
    });
  });
});
