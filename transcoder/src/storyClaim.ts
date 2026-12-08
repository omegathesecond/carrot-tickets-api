/** Claim a single Story attempt before acknowledging dispatch. The Story is
 * the durable idempotency record, shared by every transcoder instance. */
export async function claimStoryAttempt(model: any, id: string, rawKey: string, attempt: Date, owner: string): Promise<'claimed' | 'existing' | 'stale'> {
  const identity = { _id: id, 'media.rawKey': rawKey, 'media.processingStartedAt': attempt };
  const now = new Date();
  const expired = new Date(now.getTime() - 3 * 60000);
  const claim = await model.updateOne({ ...identity, 'media.status': { $in: ['processing', 'stalled'] }, 'media.transcodeClaims': { $not: { $gte: 3 } }, $or: [{ 'media.transcodeClaimedAt': { $exists: false } }, { 'media.transcodeHeartbeatAt': { $lt: expired } }] }, { $set: { 'media.status': 'processing', 'media.transcodeOwner': owner, 'media.transcodeClaimedAt': now, 'media.transcodeHeartbeatAt': now, 'media.transcodeProgressAt': now, 'media.processingStep': 0 }, $inc: { 'media.transcodeClaims': 1 }, $unset: { 'media.error': 1 } });
  if (claim.modifiedCount) return 'claimed';
  const existing = await model.findOne({ ...identity, 'media.transcodeClaimedAt': { $exists: true } }).lean();
  return existing ? 'existing' : 'stale';
}
