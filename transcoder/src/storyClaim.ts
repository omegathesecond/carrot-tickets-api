/** Claim a single Story attempt before acknowledging dispatch. The Story is
 * the durable idempotency record, shared by every transcoder instance. */
export async function claimStoryAttempt(model: any, id: string, rawKey: string, attempt: Date): Promise<'claimed' | 'existing' | 'stale'> {
  const identity = { _id: id, 'media.rawKey': rawKey, 'media.processingStartedAt': attempt };
  const now = new Date();
  const claim = await model.updateOne({ ...identity, 'media.status': 'processing', 'media.transcodeClaimedAt': { $exists: false } }, { $set: { 'media.transcodeClaimedAt': now, 'media.transcodeHeartbeatAt': now, 'media.transcodeProgressAt': now } });
  if (claim.modifiedCount) return 'claimed';
  const existing = await model.findOne({ ...identity, 'media.transcodeClaimedAt': { $exists: true } }).lean();
  return existing ? 'existing' : 'stale';
}
