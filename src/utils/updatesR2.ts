import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import crypto from 'crypto';

let client: S3Client | null = null;
function getClient(): S3Client {
  if (client) return client;
  const required = ['UPDATES_R2_ENDPOINT', 'UPDATES_R2_ACCESS_KEY_ID', 'UPDATES_R2_SECRET_ACCESS_KEY', 'UPDATES_R2_BUCKET_NAME'];
  const missing = required.filter((v) => !process.env[v]);
  if (missing.length) throw new Error(`Missing required updates-R2 env vars: ${missing.join(', ')}`);
  client = new S3Client({
    region: 'auto',
    endpoint: process.env['UPDATES_R2_ENDPOINT']!,
    credentials: {
      accessKeyId: process.env['UPDATES_R2_ACCESS_KEY_ID']!,
      secretAccessKey: process.env['UPDATES_R2_SECRET_ACCESS_KEY']!,
    },
  });
  return client;
}
function bucket(): string { return process.env['UPDATES_R2_BUCKET_NAME']!; }

export const updatesR2 = {
  rawKey(ext: string): string {
    const clean = ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
    return `updates/raw/${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${clean}`;
  },
  readyKey(id: string, name: string): string { return `updates/ready/${id}/${name}`; },
  async presignPut(key: string, contentType: string): Promise<string> {
    const cmd = new PutObjectCommand({ Bucket: bucket(), Key: key, ContentType: contentType });
    return getSignedUrl(getClient(), cmd, { expiresIn: 3600 });
  },
  publicUrl(key: string): string {
    const base = process.env['UPDATES_R2_PUBLIC_URL'];
    if (!base) throw new Error('UPDATES_R2_PUBLIC_URL not configured');
    return `${base}/${key}`;
  },
  async putBuffer(key: string, buffer: Buffer, contentType: string, cacheControl?: string, metadata?: Record<string, string>): Promise<void> {
    await getClient().send(new PutObjectCommand({ Bucket: bucket(), Key: key, Body: buffer, ContentType: contentType, CacheControl: cacheControl, Metadata: metadata }));
  },
  async getMetadata(key: string): Promise<Record<string, string>> {
    const object = await getClient().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return object.Metadata || {};
  },
  async *listKeys(prefix: string): AsyncGenerator<string> {
    let token: string | undefined;
    do {
      const page = await getClient().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix, ContinuationToken: token }));
      for (const object of page.Contents || []) if (object.Key) yield object.Key;
      if (page.IsTruncated && !page.NextContinuationToken) throw new Error('R2 object listing was truncated without a continuation token');
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  },
  async putImmutableBuffer(key: string, buffer: Buffer, contentType: string): Promise<void> {
    await getClient().send(new PutObjectCommand({ Bucket: bucket(), Key: key, Body: buffer, ContentType: contentType, IfNoneMatch: '*' }));
  },
  async getObjectBuffer(key: string, maxBytes = 40 * 1024 * 1024): Promise<Buffer> {
    const res = await getClient().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    if (res.ContentLength !== undefined && res.ContentLength > maxBytes) { (res.Body as any)?.destroy?.(); throw new Error("Image exceeds size limit"); }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of res.Body as any) {
      const chunk = Buffer.from(c); size += chunk.length;
      if (size > maxBytes) { (res.Body as any)?.destroy?.(); throw new Error("Image exceeds size limit"); }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  },
};
