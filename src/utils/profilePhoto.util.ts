import { R2Service } from './r2.service';

/** Profile photos must come from this account's explicit avatar/logo upload.
 * Arbitrary working URLs and generated profile icons are not upload evidence.
 * Displayability is checked separately by the client before the gate clears. */
export function hasUploadedProfilePhoto(type: 'buyer' | 'vendor', id: string, value?: string | null): boolean {
  if (!value) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  const namespace = `/${type === 'buyer' ? 'buyers' : 'vendors'}/${id}/${type === 'buyer' ? 'avatar' : 'logo'}/`;
  if (!url.pathname.includes(namespace)) return false;
  const publicBase = process.env['R2_PUBLIC_URL'];
  if (!publicBase) throw new Error('R2_PUBLIC_URL is required to verify profile uploads');
  const base = new URL(R2Service.getPublicUrl(`${type === 'buyer' ? 'buyers' : 'vendors'}/${id}/${type === 'buyer' ? 'avatar' : 'logo'}/`));
  if (url.origin !== base.origin || url.search || url.hash || url.username || url.password) return false;
  const folder = base.pathname;
  if (!url.pathname.startsWith(folder)) return false;
  const filename = url.pathname.slice(folder.length);
  // The image pipeline saves high.webp below a fresh UUID, rather than a
  // timestamped filename. Keep the same origin and account namespace checks.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/high\.webp$/.test(filename)) return true;
  const match = /^\d{13}-(avatar|logo)\.(?:jpe?g|jfif|png|webp|gif|avif|heic|heif)$/i.exec(filename);
  return match?.[1] === (type === 'buyer' ? 'avatar' : 'logo');
}
