import { Types } from 'mongoose';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { Follow } from '@models/follow.model';
import { AccountActivityEvent } from '@models/accountActivityEvent.model';
import { Update } from '@models/update.model';
import { BlockService } from '@services/block.service';
import { UpdateService } from '@services/update.service';
import { baseQuery, compareWhatsHot, isEligible } from '@services/whatsHot.service';
import { VISIBLE_BUSINESS_FILTER } from '@utils/businessVisibility.util';
import { OperatorType } from '@interfaces/vendor.interface';
import type { SocialActor } from '@utils/socialActor.util';

export type Ranking = 'posts' | 'views' | 'followers' | 'organizers';

export async function whatsHotRanking(kind: Ranking, actor: SocialActor | null) {
  const blocked = actor ? [...await BlockService.listBlockedIds(actor.id), ...await BlockService.listBlockerIds(actor.id)].map(id => new Types.ObjectId(id)) : [];
  const buyerFilter = { socialSuspendedAt: null, _id: { $nin: blocked } };
  const vendorFilter = { isActive: true, isSuperAdmin: { $ne: true }, verificationStatus: VISIBLE_BUSINESS_FILTER.verificationStatus, _id: { $nin: blocked } };
  if (kind === 'posts') {
    const now = new Date();
    const rows = await Update.aggregate([
      { $match: { ...baseQuery(now), hiddenFromHomeAt: null, hiddenFromDiscoverAt: null, 'activitySource.id': { $exists: false }, authorId: { $nin: blocked } } },
      { $lookup: { from: Buyer.collection.name, localField: 'authorId', foreignField: '_id', pipeline: [{ $match: buyerFilter }], as: 'buyer' } },
      { $lookup: { from: Vendor.collection.name, localField: 'authorId', foreignField: '_id', pipeline: [{ $match: vendorFilter }], as: 'vendor' } },
      { $match: { $or: [{ authorType: 'buyer', 'buyer.0': { $exists: true } }, { authorType: 'vendor', 'vendor.0': { $exists: true } }] } },
      { $project: { activityDate: 1, createdAt: 1, likeCount: 1, commentCount: 1, viewCount: 1 } },
    ]).allowDiskUse(true);
    const ranked = rows.filter(row => isEligible(row, now)).sort(compareWhatsHot).slice(0, 20);
    const docs = await Update.find({ _id: { $in: ranked.map(row => row._id) } });
    const indexed = new Map(docs.map(doc => [String(doc._id), doc]));
    return UpdateService.buildUpdateSlides(ranked.map(row => indexed.get(String(row._id))).filter((doc): doc is NonNullable<typeof doc> => !!doc), actor);
  }
  const organizer = kind === 'organizers';
  const model = organizer ? Vendor : Buyer;
  const filter = organizer ? { ...vendorFilter, operatorType: { $in: [OperatorType.EVENTS, OperatorType.BOTH] } } : buyerFilter;
  const collection = kind === 'views' ? AccountActivityEvent.collection.name : Follow.collection.name;
  const lookup = kind === 'views'
    ? { from: collection, localField: '_id', foreignField: 'ownerId', pipeline: [{ $match: { kind: 'profile_view' } }, { $count: 'count' }], as: 'counts' }
    : { from: collection, localField: '_id', foreignField: 'targetId', pipeline: [{ $match: { targetType: organizer ? 'organizer' : 'buyer' } }, { $count: 'count' }], as: 'counts' };
  const rows = await model.aggregate([{ $match: filter }, { $lookup: lookup }, { $set: { count: { $ifNull: [{ $arrayElemAt: ['$counts.count', 0] }, 0] } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 20 }]).allowDiskUse(true);
  const following = actor ? await Follow.find({ followerType: actor.type, followerId: actor.id, targetType: organizer ? 'organizer' : 'buyer', targetId: { $in: rows.map(row => row._id) } }).select('targetId').lean() : [];
  const followed = new Set(following.map(row => String(row.targetId)));
  return rows.map(row => ({ id: String(row._id), type: organizer ? 'organizer' : 'buyer', accountRole: organizer ? undefined : row.accountRole, name: organizer ? row.businessName : row.name, username: organizer ? row.slug : row.username, avatarUrl: organizer ? row.logoUrl : row.avatarUrl, count: row.count, isFollowing: followed.has(String(row._id)), isSelf: !!actor && actor.type === (organizer ? 'vendor' : 'buyer') && actor.id === String(row._id) }));
}
