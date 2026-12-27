import { Update } from '@models/update.model';
import { BlockService } from '@services/block.service';
import type { SocialActor } from '@utils/socialActor.util';
import { HttpError } from '@utils/httpError.util';

export type DownloadSurface = 'home' | 'discover';

/** Resolve a download from live post state, never from a client-supplied URL or key. */
export async function resolveDownloadMedia(id: string, index: number, surface: DownloadSurface, actor: SocialActor | null) {
  const post = await Update.findById(id).lean();
  if (!post || post.status !== 'active' || post.activitySource?.id ||
      (surface === 'home' ? post.hiddenFromHomeAt : post.hiddenFromDiscoverAt)) {
    throw new HttpError(404, 'Media unavailable');
  }
  if (actor && await BlockService.isBlockedEitherWay(actor.id, String(post.authorId))) {
    throw new HttpError(404, 'Media unavailable');
  }
  const item = post.media[index];
  if (!item || item.status !== 'ready') throw new HttpError(404, 'Media unavailable');
  // Download the published high-quality crop; uncropped originals stay private.
  // Legacy media without variants keeps its existing stored-source contract.
  const avatarPrefix = `buyers/${String(post.authorId)}/avatar/`;
  const imageHigh = post.kind === 'image' ? item.image?.high?.key : undefined;
  const key = imageHigh || (((post.kind === 'image' && item.image?.url) ||
    (post.kind === 'video' && item.video)) ? item.rawKey : null);
  if (!key) throw new HttpError(404, 'Media unavailable');
  const isAvatar = post.kind === 'image' && post.authorType === 'buyer' &&
    key.startsWith(avatarPrefix) && /^(?:\d{13}-avatar\.[a-zA-Z0-9_]+|[a-f0-9-]{36}\/high\.webp)$/.test(key.slice(avatarPrefix.length));
  if (!isAvatar && !/^updates\/(raw\/[a-zA-Z0-9.-]+|images\/[a-f0-9-]{36}\/high\.webp|ready\/[a-f0-9]{24}\/720\.mp4)$/.test(key)) {
    throw new HttpError(404, 'Media unavailable');
  }
  return { key, kind: post.kind, source: isAvatar ? 'avatar' as const : 'updates' as const };

}
