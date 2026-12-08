// identical env contract to the API's updatesR2
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

const client = new S3Client({
  region: 'auto', endpoint: process.env.UPDATES_R2_ENDPOINT,
  credentials: { accessKeyId: process.env.UPDATES_R2_ACCESS_KEY_ID!, secretAccessKey: process.env.UPDATES_R2_SECRET_ACCESS_KEY! },
});
const bucket = process.env.UPDATES_R2_BUCKET_NAME!;

async function bounded<T>(signal: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  if (!signal) return operation(controller.signal);
  const abort = () => controller.abort();
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 5 * 60000);
  try { return await operation(controller.signal); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

export async function getObject(key: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  return bounded(signal, async (active) => {
    const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: active });
    const chunks: Buffer[] = []; let size = 0;
    const body = r.Body as any;
    const stop = () => body.destroy(new Error('Media download interrupted'));
    active.addEventListener('abort', stop, { once: true });
    if (active.aborted) stop();
    try {
      for await (const c of body) { const chunk = Buffer.from(c); size += chunk.length; if (size > maxBytes) throw new Error('Media exceeds size limit'); chunks.push(chunk); }
      return Buffer.concat(chunks);
    } finally { active.removeEventListener('abort', stop); }
  });
}

export async function putObject(key: string, body: Buffer, contentType: string, signal?: AbortSignal): Promise<void> {
  await bounded(signal, async (active) => { await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }), { abortSignal: active }); });
}

export function publicUrl(key: string): string { return `${process.env.UPDATES_R2_PUBLIC_URL}/${key}`; }
