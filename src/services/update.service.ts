import { createImageRenditions, MAX_IMAGE_BYTES, type ImageCrop } from '@services/imageRenditions.service';
import { publishLikeActivity, removeActivity } from '@services/activityPost.service';
import { Update, IUpdate } from '@models/update.model';
import { UpdateReaction } from '@models/updateReaction.model';
import { Vendor } from '@models/vendor.model';
import { Buyer } from '@models/buyer.model';
import { updatesR2 } from '@utils/updatesR2';
import { extractHashtags } from '@utils/hashtags.util';
import { triggerTranscode, TranscodeDispatchRejected } from '@services/transcode.client';
import type { UpdateAuthorType, UpdateCategory, UpdateFeature, UpdateKind } from '@interfaces/update.interface';
import type { WhatsHotCategory } from '@/constants/whatsHotCategories';
import { isActorAuthorOf, type SocialActor } from '@utils/socialActor.util';
import { toggleReactionGeneric } from '@services/reactions.service';
import { AccountActivityService } from '@services/accountActivity.service';

interface CreateInput {
  authorType: UpdateAuthorType;
  authorId: string;
  kind: UpdateKind;
  category?: UpdateCategory;
  caption: string;
  location?: string;
  eventId?: string;
  items: { ext: string; contentType: string; crop?: ImageCrop }[];
  feature?: UpdateFeature;
  hotCategory?: WhatsHotCategory;
  venue?: string;
  activityDate?: Date;
  draftId?: string;
}

export async function createUpdate(input: CreateInput): Promise<{ update: IUpdate; uploads: { index: number; uploadUrl: string }[] }> {
  const prepared = await Promise.all(input.items.map(async (it, index) => {
    const rawKey = updatesR2.rawKey(it.ext);
    const uploadUrl = await updatesR2.presignPut(rawKey, it.contentType);
    return { index, rawKey, uploadUrl };
  }));
  let update: IUpdate;
  try {
  update = await Update.create({
    ...(input.draftId ? { _id: input.draftId } : {}),
    authorType: input.authorType,
    authorId: input.authorId,
    kind: input.kind,
    category: input.category ?? 'general',
    caption: input.caption ?? '',
    location: input.location || null,
    hashtags: extractHashtags(input.caption),
    eventId: input.eventId,
    media: prepared.map((p) => ({ rawKey: p.rawKey, status: 'processing', crop: input.items[p.index]?.crop })),
    feature: input.feature ?? null,
    hotCategory: input.hotCategory ?? null,
    venue: input.venue ?? null,
    activityDate: input.activityDate ?? null,
  });
  } catch (error: any) {
    if (!input.draftId || error?.code !== 11000) throw error;
    const existing = await Update.findById(input.draftId);
    if (!existing || existing.status !== 'active' || existing.authorType !== input.authorType || String(existing.authorId) !== input.authorId || existing.kind !== input.kind || existing.caption !== input.caption || existing.media.length !== input.items.length || existing.media.some((m, index) => m.status !== 'processing' || m.processingStartedAt || JSON.stringify(m.crop ? { left: m.crop.left, top: m.crop.top, width: m.crop.width, height: m.crop.height } : null) !== JSON.stringify(input.items[index]?.crop ?? null))) {
      throw new Error('Draft cannot be reused');
    }
    // Revalidate ownership and the unpublished state before renewing a URL.
    // This is not a browser lease and does not impose an upload-age cutoff.
    const reusable = await Update.findOne({ _id: existing._id, authorType: input.authorType, authorId: input.authorId, status: 'active', 'media.0.status': 'processing', 'media.0.processingStartedAt': { $exists: false } });
    if (!reusable) throw new Error('Draft cannot be reused');
    update = reusable;
    return { update, uploads: await Promise.all(existing.media.map(async (m, index) => ({ index, uploadUrl: await updatesR2.presignPut(m.rawKey, input.items[index]!.contentType) }))) };
  }
  return { update, uploads: prepared.map((p) => ({ index: p.index, uploadUrl: p.uploadUrl })) };
}

export interface EditUpdateInput {
  caption?: string;
  hotCategory?: WhatsHotCategory;
  venue?: string;
  activityDate?: Date;
}

/**
 * Content owners editing a published post "without re-uploading the media"
 * (What's Hot spec §5) — media/eventId/feature are immutable here; only the
 * caption and, for a What's Hot post, its venue/category/activityDate.
 * `caption` re-derives hashtags the same way createUpdate does, so an edit
 * that adds/removes a `#tag` stays consistent with topic/hashtag lookups,
 * and stamps `editedAt` so every surface can show an "Edited" label.
 * Hot-field edits alone don't touch `editedAt` — the caption itself is
 * unchanged, so there's nothing to flag as edited.
 */
export async function editUpdate(id: string, input: EditUpdateInput): Promise<IUpdate | null> {
  const update = await Update.findById(id);
  if (!update) return null;
  if (input.caption !== undefined) {
    update.caption = input.caption;
    update.hashtags = extractHashtags(input.caption);
    update.editedAt = new Date();
  }
  if (update.feature === 'whats-hot') {
    if (input.hotCategory !== undefined) update.hotCategory = input.hotCategory;
    if (input.venue !== undefined) update.venue = input.venue;
    if (input.activityDate !== undefined) update.activityDate = input.activityDate;
  }
  await update.save();
  return update;
}

export async function finalizeUpdate(id: string): Promise<IUpdate> {
  const update = await Update.findById(id);
  if (!update) throw new Error('Update not found');
  if (update.kind === 'image') {
    for (const item of update.media) {
      if (item.status === 'ready') continue;
      try {
        const source = await updatesR2.getObjectBuffer(item.rawKey, MAX_IMAGE_BYTES);
        const result = await createImageRenditions(source, item.crop);
        item.image = { url: result.high.url, width: result.high.width, height: result.high.height, ...result };
        item.status = 'ready'; item.error = undefined;
        await update.save();
      } catch (error) {
        item.status = 'failed'; item.error = 'Image processing failed. Please retry.';
        await update.save();
        throw error;
      }
    }
    await update.save();
    return update;
  }
  // Claim the initial dispatch atomically. An uncertain HTTP response can be
  // retried without dispatching the same post twice.
  const claimed = await Update.findOneAndUpdate(
    { _id: id, status: 'active', 'media.0.processingStartedAt': { $exists: false }, 'media.0.status': 'processing' },
    { $set: { 'media.0.processingStartedAt': new Date() } },
    { new: true },
  );
  if (!claimed) return (await Update.findById(id))!;
  triggerTranscode({ id: claimed.id, media: claimed.media, collection: 'updates', attempt: claimed.media[0]?.processingStartedAt }).catch(async (err) => {
    console.error('triggerTranscode failed:', err?.message);
    // Transport failures may have accepted the job; the sweep reconciles the
    // same attempt. Only an explicit rejection without a claim is terminal.
    if (!(err instanceof TranscodeDispatchRejected)) return;
    try {
      await Update.updateOne({ _id: id, status: 'active', 'media.0.status': 'processing', 'media.0.processingStartedAt': claimed.media[0]?.processingStartedAt, 'media.0.transcodeClaimedAt': { $exists: false } }, { $set: { 'media.0.status': 'failed', 'media.0.error': 'Video processing could not be started. Please retry.' } });
    } catch (writeError) { console.error('Could not record transcode dispatch failure:', writeError); }
  });
  return claimed;
}

export async function getUpdate(id: string): Promise<IUpdate | null> {
  return Update.findById(id);
}

const counterField = (type: 'like' | 'save') => (type === 'like' ? 'likeCount' : 'saveCount');

export async function toggleReaction(updateId: string, actor: SocialActor, type: 'like' | 'save') {
  const { active } = await toggleReactionGeneric({
    reactionModel: UpdateReaction,
    targetModel: Update,
    targetField: 'updateId',
    targetId: updateId,
    actor,
    type,
    counterField: counterField(type),
  });
  if (type === 'like') {
    if (active) await publishLikeActivity(actor, updateId);
    else await removeActivity(actor, 'like_post', 'update', updateId);
  }
  const u = await Update.findById(updateId).select('likeCount saveCount').lean();
  return { active, likeCount: u?.likeCount ?? 0, saveCount: u?.saveCount ?? 0 };
}

export async function recordShare(updateId: string) {
  const u = await Update.findByIdAndUpdate(updateId, { $inc: { shareCount: 1 } }, { new: true }).select('shareCount').lean();
  return { shareCount: u?.shareCount ?? 0 };
}

/**
 * `viewCount` increments for EVERY view including anonymous ones (the
 * public-facing counter shown on the post). `actor`, when the caller is
 * signed in, additionally records a My Account insight for the post's
 * author (spec §1) — buyer-authored posts only; organizer brands have their
 * own analytics. Self-views and repeats are filtered inside
 * AccountActivityService.record, not here.
 */
export async function recordView(updateId: string, actor?: SocialActor | null): Promise<{ viewCount: number }> {
  const u = await Update.findByIdAndUpdate(updateId, { $inc: { viewCount: 1 } }, { new: true })
    .select('viewCount authorType authorId')
    .lean();
  if (u && actor && u.authorType === 'buyer') {
    AccountActivityService.record({
      ownerId: String(u.authorId), actorType: actor.type, actorId: actor.id, kind: 'post_view', targetId: updateId,
    }).catch((err) => console.error('[account-activity] post_view record failed:', err));
  }
  return { viewCount: u?.viewCount ?? 0 };
}

export async function getViewerReactions(updateIds: string[], actor: SocialActor): Promise<Record<string, { liked: boolean; saved: boolean }>> {
  const rows = await UpdateReaction.find({ updateId: { $in: updateIds }, actorType: actor.type, buyerId: actor.id }).lean();
  const map: Record<string, { liked: boolean; saved: boolean }> = {};
  for (const id of updateIds) map[String(id)] = { liked: false, saved: false };
  for (const r of rows) {
    const k = String(r.updateId);
    if (!map[k]) map[k] = { liked: false, saved: false };
    if (r.type === 'like') map[k].liked = true;
    if (r.type === 'save') map[k].saved = true;
  }
  return map;
}

export class UpdateService {
  /** Serialize raw Update docs to feed-slide DTOs — author hydrated from
   *  Vendor/Buyer, viewerReactions defaulted to {liked:false,saved:false} and
   *  viewerIsAuthor to false when unauthenticated. Mirrors the update-slide
   *  shape feed.service.ts already produces, so callers get one definition. */
  static async buildUpdateSlides(updates: IUpdate[], actor: SocialActor | null): Promise<any[]> {
    if (updates.length === 0) return [];
    const vendorIds = updates.filter((u) => u.authorType === 'vendor').map((u) => String(u.authorId));
    const buyerIds = updates.filter((u) => u.authorType === 'buyer').map((u) => String(u.authorId));
    const vendors = vendorIds.length ? await Vendor.find({ _id: { $in: vendorIds } }).select('businessName logoUrl slug') : [];
    const buyers = buyerIds.length ? await Buyer.find({ _id: { $in: buyerIds } }).select('name username avatarUrl') : [];
    const vMap = new Map(vendors.map((v: any) => [String(v._id), v]));
    const bMap = new Map(buyers.map((b: any) => [String(b._id), b]));
    const reactions = actor ? await getViewerReactions(updates.map((u) => String(u._id)), actor) : {};

    return updates.map((u) => {
      const author = u.authorType === 'vendor'
        ? { type: 'organizer', id: String(u.authorId), name: vMap.get(String(u.authorId))?.businessName ?? 'Organizer', avatarUrl: vMap.get(String(u.authorId))?.logoUrl ?? null, slug: vMap.get(String(u.authorId))?.slug ?? null }
        : { type: 'buyer', id: String(u.authorId), name: bMap.get(String(u.authorId))?.name ?? null, username: bMap.get(String(u.authorId))?.username ?? null, avatarUrl: bMap.get(String(u.authorId))?.avatarUrl ?? null };
      return {
        type: 'update', id: String(u._id), sortAt: u.createdAt.toISOString(),
        kind: u.kind, category: u.category ?? 'general', caption: u.caption, location: u.location ?? null,
        editedAt: u.editedAt ? u.editedAt.toISOString() : null, media: u.media,
        likeCount: u.likeCount, saveCount: u.saveCount, shareCount: u.shareCount, viewCount: u.viewCount ?? 0,
        eventId: u.eventId ? String(u.eventId) : null, author,
        viewerReactions: reactions[String(u._id)] ?? { liked: false, saved: false },
        viewerIsAuthor: isActorAuthorOf(u.authorType, u.authorId, actor),
      };
    });
  }
}
