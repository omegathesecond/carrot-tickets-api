/** Read-only inventory. Uses native collection reads (no model init/index writes).
 * stdout contains internal image references; save it in an owner-only file.
 * No writes, migration, deletion, or image generation are performed here. */
import { MongoClient } from 'mongodb';
import sharp from 'sharp';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const { updatesR2 } = require('../dist/utils/updatesR2.js');
const { R2Service } = require('../dist/utils/r2.service.js');
export function references(value, path = '') {
  if (typeof value === 'string' && /^https?:\/\//.test(value)) return [{path, currentUrl: value, sourceKey: null, sourceUrl: null, crop: null}];
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap((item, i) => references(item, `${path}.${i}`));
  const out = [];
  if (value.image?.url && !value.video) out.push({path, currentUrl: value.image.url, sourceKey: value.image.original?.key ?? value.rawKey ?? null, sourceUrl: value.image.original?.url ?? null, crop: value.crop ?? value.image.crop ?? null});
  for (const [key, item] of Object.entries(value)) {
    if (['original', 'high', 'display', 'thumbnail', 'video', 'image'].includes(key)) continue;
    if (typeof item === 'string' && /^https?:\/\//.test(item) && /(?:image|avatar|logo|poster|thumbnail|artwork|gallery|photo|media)/i.test(key)) out.push({path: `${path}.${key}`, currentUrl: item, sourceKey: null, sourceUrl: null, crop: null});
    else if (item && typeof item === 'object') out.push(...references(item, `${path}.${key}`));
  }
  return out;
}
export function eligibility(source, current, crop) {
  if (!source) return 'no-retained-original';
  if (!current) return 'current-image-unavailable';
  if (source.sha256 === current.sha256) return 'already-best-retained-source';
  if (crop) return 'crop-must-be-preserved';
  const sameAspect = Math.abs(source.width / source.height - current.width / current.height) < 0.01;
  return sameAspect && source.width >= current.width && source.height >= current.height && (source.width > current.width || source.height > current.height) ? 'larger-retained-source' : 'no-proven-quality-recovery';
}
async function main() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required');
  const limitArg = process.argv.find(arg => arg.startsWith('--limit='));
  const limit = limitArg ? Number(limitArg.split('=')[1]) : 50000;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid inventory limit');
  const client = new MongoClient(process.env.MONGODB_URI, {serverSelectionTimeoutMS: 20000, appName: 'carrot-read-only-image-inventory'});
  await client.connect();
  const cache = new Map();
  let errors = 0;
  const metadata = async (key, store) => {
    const cacheKey = store + ':' + key;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    const read = store === 'updates' ? updatesR2.getObjectBuffer(key, 40 * 1024 * 1024) : R2Service.getBuffer(key, 40 * 1024 * 1024);
    const result = await read;
    const m = await sharp(result, {limitInputPixels: 40_000_000}).metadata();
    const rotated = m.orientation >= 5 && m.orientation <= 8;
    const item = {width: rotated ? m.height : m.width, height: rotated ? m.width : m.height, format: m.format, bytes: result.length, sha256: crypto.createHash('sha256').update(result).digest('hex')};
    if (!item.width || !item.height) throw new Error('Image dimensions unavailable');
    cache.set(cacheKey, item); return item;
  };
  const location = url => {
    for (const [env, store] of [['UPDATES_R2_PUBLIC_URL', 'updates'], ['R2_PUBLIC_URL', 'legacy']]) {
      const base = process.env[env]?.replace(/\/$/, '');
      if (base && url?.startsWith(base + '/')) return {store, key: url.slice(base.length + 1)};
    }
    return null;
  };
  try {
    const resumeArg = process.argv.find(arg => arg.startsWith('--resume='));
    const previous = new Map(resumeArg ? fs.readFileSync(resumeArg.slice(9), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.type === 'image' && !row.error).map(row => [JSON.stringify([row.collection,row.id,row.path,row.currentUrl,row.sourceKey]), row]) : []);
    const collections = ['updates','stories','eventplanmessages','eventplans','weekendstatuses','buyers','vendors','events','imageassetrecords'];
    console.log(JSON.stringify({type: 'inventory', readOnly: true, limitPerCollection: limit, startedAt: new Date().toISOString()}));
    for (const name of collections) {
      const collection = client.db().collection(name);
      // Explicit projections omit customer contact, authentication and payment data.
      const projection = name === 'buyers' ? {avatarUrl: 1} : name === 'vendors' ? {logoUrl: 1, 'apps.tickets.logoUrl': 1} : name === 'events' ? {posterUrl: 1, thumbnailUrl: 1, galleryImages: 1, wristbandArtworkUrl: 1} : name === 'imageassetrecords' ? {publicUrl: 1, asset: 1} : {media: 1, coverImage: 1, coverMedia: 1, planMedia: 1, image: 1, rawKey: 1};
      let count = 0;
      const pending = new Set();
      for await (const doc of collection.find({}, {projection}).limit(limit)) {
        count++;
        let refs = references(doc);
        if (name === 'imageassetrecords' && doc.asset) refs = [{path: 'asset', currentUrl: doc.publicUrl, sourceKey: doc.asset.original?.key ?? null, sourceUrl: doc.asset.original?.url ?? null, crop: doc.asset.crop ?? null}];
        for (const ref of refs) {
          const operation = (async () => {
          const record = {type: 'image', collection: name, id: String(doc._id), ...ref};
          const prior = previous.get(JSON.stringify([name, record.id, ref.path, ref.currentUrl, ref.sourceKey]));
          if (prior) {console.log(JSON.stringify({...prior, reusedReadAt: 'previous-inventory'})); return;}
          try {
            const currentLocation = location(ref.currentUrl);
            const sourceLocation = ref.sourceKey ? location(ref.sourceUrl) ?? (/^updates\//.test(ref.sourceKey) ? {store: 'updates', key: ref.sourceKey} : /^(buyers|vendors|events|marketplace)\//.test(ref.sourceKey) ? {store: 'legacy', key: ref.sourceKey} : null) : null;
            if (ref.sourceKey && !sourceLocation) throw new Error('Unknown retained source storage');
            // No distinct retained source can improve this reference. State the
            // storage comparison explicitly, without inventing dimensions/hashes
            // or claiming that bytes were read. Only potential recoveries need
            // full source/current reads and a dimension/hash comparison.
            if (!sourceLocation || (currentLocation && sourceLocation.store === currentLocation.store && sourceLocation.key === currentLocation.key)) {
              console.log(JSON.stringify({...record, eligibility: sourceLocation ? 'same-stored-object-no-separate-original' : 'no-retained-original', readState: 'not-read-no-distinct-source'}));
              return;
            }
            const current = currentLocation ? await metadata(currentLocation.key, currentLocation.store) : null;
            const source = sourceLocation ? await metadata(sourceLocation.key, sourceLocation.store) : null;
            console.log(JSON.stringify({...record, current, source, eligibility: eligibility(source, current, ref.crop), ...(!currentLocation && {limitation: 'external-or-unrecognized-storage-url'})}));
          } catch (error) {
            errors++;
            console.log(JSON.stringify({...record, eligibility: 'unverified-read-failed', error: {name: error.name, status: error.$metadata?.httpStatusCode ?? null}}));
          }
          })();
          pending.add(operation);
          operation.finally(() => pending.delete(operation));
          // Four bounded metadata reads; buffers are released after each record.
          if (pending.size >= 4) await Promise.race(pending);
        }
      }
      await Promise.all(pending);
      console.log(JSON.stringify({type: 'collection', collection: name, scanned: count, truncated: count === limit && await collection.countDocuments({}) > limit}));
    }
    console.log(JSON.stringify({type: 'complete', readOnly: true, errors, finishedAt: new Date().toISOString()}));
    if (errors) process.exitCode = 2;
  } finally { await client.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(JSON.stringify({type: 'fatal', error: error.name})); process.exitCode = 1; });
