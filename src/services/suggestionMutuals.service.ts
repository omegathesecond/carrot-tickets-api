import { Follow } from '@models/follow.model';
import { Block } from '@models/block.model';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { VISIBLE_BUSINESS_FILTER } from '@utils/businessVisibility.util';
import type { SocialActor } from '@utils/socialActor.util';

type Mutual = { accountRole?: 'user' | 'entertainer'; id: string; type: 'buyer' | 'organizer'; operatorType: string | null; name: string; username: string | null; avatarUrl: string | null };

/** Resolve only visible intersections of the viewer's following graph and each target's followers. */
export async function suggestionMutuals(actor: SocialActor | null, targetType: 'buyer' | 'organizer', targets: string[]): Promise<Map<string, Mutual[]>> {
  const result = new Map<string, Mutual[]>();
  if (!actor || !targets.length) return result;
  const following = await Follow.find({ followerType: actor.type, followerId: actor.id }).select('targetType targetId').lean();
  const edges = await Follow.find({ targetType, targetId: { $in: targets }, $or: [
    { followerType: 'buyer', followerId: { $in: following.filter(f => f.targetType === 'buyer').map(f => f.targetId) } },
    { followerType: 'vendor', followerId: { $in: following.filter(f => f.targetType === 'organizer').map(f => f.targetId) } },
  ] }).select('targetId followerId followerType').lean();
  const ids = [...new Set(edges.map(e => String(e.followerId)))];
  if (!ids.length) return result;
  const [blocks, buyers, vendors] = await Promise.all([
    Block.find({ $or: [{ blockerId: { $in: [actor.id, ...targets] }, blockedId: { $in: ids } }, { blockedId: { $in: [actor.id, ...targets] }, blockerId: { $in: ids } }] }).lean(),
    Buyer.find({ _id: { $in: ids }, socialSuspendedAt: null }).select('name username avatarUrl accountRole').lean(),
    Vendor.find({ _id: { $in: ids }, isActive: true, verificationStatus: VISIBLE_BUSINESS_FILTER.verificationStatus, isSuperAdmin: { $ne: true } }).select('businessName slug logoUrl operatorType').lean(),
  ]);
  const blocked = new Set(blocks.flatMap(b => [`${b.blockerId}:${b.blockedId}`, `${b.blockedId}:${b.blockerId}`]));
  const people = new Map<string, Mutual>();
  buyers.forEach(b => people.set(`buyer:${b._id}`, { id: String(b._id), type: 'buyer', accountRole: b.accountRole, operatorType: null, name: b.name || b.username || 'User', username: b.username ?? null, avatarUrl: b.avatarUrl ?? null }));
  vendors.forEach(v => people.set(`vendor:${v._id}`, { id: String(v._id), type: 'organizer', operatorType: v.operatorType, name: v.businessName, username: v.slug ?? null, avatarUrl: v.logoUrl ?? null }));
  for (const edge of edges) {
    const id = String(edge.followerId), target = String(edge.targetId);
    const person = people.get(`${edge.followerType}:${id}`);
    if (!person || blocked.has(`${actor.id}:${id}`) || blocked.has(`${target}:${id}`)) continue;
    const list = result.get(target) ?? [];
    list.push(person); result.set(target, list);
  }
  return result;
}
