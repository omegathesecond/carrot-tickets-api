export type UpdateAuthorType = 'vendor' | 'buyer';
export type UpdateKind = 'video' | 'image';
export type UpdateMediaStatus = 'processing' | 'stalled' | 'ready' | 'failed';

/** Content category, distinct from `kind` (which is media-shape only).
 *  'general' is the default for every ordinary post; 'weekend_recap' opts a
 *  post into the Weekend Recap Home-feed section/See-All page while it stays
 *  a completely normal Update everywhere else (Discover, profile, event
 *  Posts tab, moderation, reactions). */
export const UPDATE_CATEGORIES = ['general', 'weekend_recap'] as const;
export type UpdateCategory = (typeof UPDATE_CATEGORIES)[number];

/** Section membership for a post beyond the plain feed/profile/event
 *  destinations every Update already publishes to. Currently just "What's
 *  Hot This Weekend" (spec: promoting upcoming-weekend content) — an Update
 *  with `feature: 'whats-hot'` is a completely normal post everywhere else
 *  (profile grid, event Posts tab, Discover) and ADDITIONALLY eligible for
 *  the What's Hot rail/See All page while its weekend hasn't ended yet (see
 *  @services/whatsHot.service). Independent of `category` above — a post can
 *  be `category: 'weekend_recap'` and/or `feature: 'whats-hot'`. */
export type UpdateFeature = 'whats-hot';

export interface UpdateVideoMedia {
  url: string;          // 720p mp4 (primary)
  url480?: string;      // 480p mp4 (low-bandwidth)
  poster: string;       // JPG poster
  width: number;
  height: number;
  durationSec: number;
}
import type { ImageAsset, ImageCrop } from '@services/imageRenditions.service';
export interface UpdateImageMedia {
  url: string;
  width: number;
  height: number;
  original?: ImageAsset; high?: ImageAsset; display?: ImageAsset; thumbnail?: ImageAsset;
}
export interface UpdateMedia {
  rawKey: string;
  crop?: ImageCrop;
  status: UpdateMediaStatus;
  video?: UpdateVideoMedia;
  image?: UpdateImageMedia;
  error?: string;
  processingStep?: number; // completed transcoder steps, out of seven
  processingStartedAt?: Date;   // for the reconcile sweep
  transcodeClaimedAt?: Date;
  transcodeOwner?: string;
  transcodeClaims?: number;
  transcodeHeartbeatAt?: Date;
  transcodeProgressAt?: Date;
}
// Update.media is a 1..5 item carousel (photos-only; a video post is always
// a length-1 array — see update.model.ts's validator). Story.media stays a
// single embedded UpdateMedia — do not change StoryMedia's cardinality.
