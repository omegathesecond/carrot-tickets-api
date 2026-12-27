import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

export function secretKey(name: string): Buffer {
  const encoded = process.env[name];
  if (!encoded || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) {
    throw new Error(name + ' must be a base64-encoded 32-byte key');
  }
  return Buffer.from(encoded, 'base64');
}

// Each caller supplies its own key and binds the bytes to their intended record.
export function seal(bytes: Buffer, context: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}
export function openValue(data: Buffer, context: string, key: Buffer) {
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
}
