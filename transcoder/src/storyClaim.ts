/** Claim a single Story attempt before acknowledging dispatch. The Story is
 * the durable idempotency record, shared by every transcoder instance. */
export async function claimMediaAttempt(model: any, id: string, rawKey: string, attempt: Date, owner: string, prefix: 'media' | 'media.0'): Promise<'claimed' | 'existing' | 'stale'> {
  const identity = { _id: id, ...(prefix === 'media.0' ? { status: 'active' } : {}), [`${prefix}.rawKey`]: rawKey, [`${prefix}.processingStartedAt`]: attempt };
  const now = new Date();
  const expired = new Date(now.getTime() - 3 * 60000);
  const claim = await model.updateOne({ ...identity, [`${prefix}.status`]: { $in: ['processing', 'stalled'] }, [`${prefix}.transcodeClaims`]: { $not: { $gte: 3 } }, $or: [{ [`${prefix}.transcodeClaimedAt`]: { $exists: false } }, { [`${prefix}.transcodeHeartbeatAt`]: { $lt: expired } }] }, { $set: { [`${prefix}.status`]: 'processing', [`${prefix}.transcodeOwner`]: owner, [`${prefix}.transcodeClaimedAt`]: now, [`${prefix}.transcodeHeartbeatAt`]: now, [`${prefix}.transcodeProgressAt`]: now, [`${prefix}.processingStep`]: 0 }, $inc: { [`${prefix}.transcodeClaims`]: 1 }, $unset: { [`${prefix}.error`]: 1 } });
  if (claim.modifiedCount) return 'claimed';
  const existing = await model.findOne({ ...identity, [`${prefix}.transcodeClaimedAt`]: { $exists: true } }).lean();
  return existing ? 'existing' : 'stale';
}
