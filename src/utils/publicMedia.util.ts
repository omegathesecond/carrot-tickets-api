/** Expose display assets without revealing the uncropped source or upload key. */
export function publicImage(image: any): any {
  if (!image) return image;
  const asset = (value: any) => value && ({ url: value.url, width: value.width, height: value.height, contentType: value.contentType, bytes: value.bytes });
  return { url: image.url, width: image.width, height: image.height,
    ...(image.high && { high: asset(image.high) }), ...(image.display && { display: asset(image.display) }),
    ...(image.thumbnail && { thumbnail: asset(image.thumbnail) }) };
}
export function publicMedia(media: any): any {
  if (!media || !media.image) return media;
  const plain = typeof media.toObject === 'function' ? media.toObject() : media;
  const { rawKey, crop, imageClaimToken, imageClaimExpiresAt, ...rest } = plain;
  return { ...rest, image: publicImage(plain.image) };
}
