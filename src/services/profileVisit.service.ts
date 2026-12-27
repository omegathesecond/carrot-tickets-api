import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { ProfileVisit, ProfileVisitor, ProfileOpening } from '@models/profileVisit.model';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { HttpError } from '@utils/httpError.util';
import { HEX24 } from '@utils/controllerHelpers.util';
import type { SocialActor, SocialActorType } from '@utils/socialActor.util';

// The display seed is separate from real visit records and never changes as an account ages.
const BASELINE_CUTOFF = new Date('2026-12-08T00:00:00.000Z');
export function profileBaseline(type: SocialActorType, id: string, createdAt: Date): number {
  const n = createHash('sha256').update(`${type}:${id}`).digest().readUInt32BE(0);
  return createdAt >= BASELINE_CUTOFF ? n % 4 : 10 + n % 141;
}

export class ProfileVisitService {
  static async count(targetType: SocialActorType, targetId: string, actor: SocialActor | null, visitId?: string) {
    if (!['buyer', 'vendor'].includes(targetType) || !HEX24.test(targetId)) throw new HttpError(400, 'Invalid profile');
    targetId = targetId.toLowerCase();
    const target = targetType === 'buyer'
      ? await Buyer.findById(targetId).select('createdAt accountRole').lean()
      : await Vendor.findOne({ _id: targetId, isActive: true, isSuperAdmin: { $ne: true } }).select('createdAt').lean();
    if (!target) throw new HttpError(404, 'Profile not found');
    if (visitId !== undefined) {
      if (!actor) throw new HttpError(401, 'Sign in to record a profile visit');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(visitId)) throw new HttpError(400, 'Invalid visit ID');
      if (!(actor.type === targetType && actor.id.toLowerCase() === targetId)) {
        await ProfileOpening.init();
        try {
          await ProfileOpening.create({ targetType, targetId, actorType: actor.type, actorId: actor.id, visitId: visitId.toLowerCase() });
        } catch (error: any) {
          if (error?.code !== 11000) throw error;
          const existing = await ProfileOpening.findOne({ visitId: visitId.toLowerCase() }).lean();
          if (!existing || existing.targetType !== targetType || String(existing.targetId) !== targetId || existing.actorType !== actor.type || String(existing.actorId) !== actor.id.toLowerCase()) throw new HttpError(409, 'Visit ID already used');
        }
      }
    }
    // Retain the previously recorded visitor history without treating the seed as a visit.
    const ownKey = `${targetType}:${targetId}`;
    const [old, openings] = await Promise.all([
      ProfileVisit.aggregate<{ count: number }>([
        { $match: { targetType, targetId: new Types.ObjectId(targetId) } },
        { $lookup: { from: ProfileVisitor.collection.name, localField: 'visitorKey', foreignField: 'guestKey', as: 'identity' } },
        { $project: { key: { $ifNull: [{ $arrayElemAt: ['$identity.actorKey', 0] }, '$visitorKey'] } } },
        { $match: { key: { $ne: ownKey } } }, { $group: { _id: '$key' } }, { $count: 'count' },
      ]),
      ProfileOpening.countDocuments({ targetType, targetId }),
    ]);
    return { profileViewCount: ('accountRole' in target && target.accountRole === 'entertainer' ? 0 : profileBaseline(targetType, targetId, target.createdAt)) + (old[0]?.count ?? 0) + openings };
  }
}
