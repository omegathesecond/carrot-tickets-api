import {test} from 'node:test';
import assert from 'node:assert/strict';
import {references, eligibility} from './inventory-legacy-images.mjs';
test('binds retained raw sources to their exact image without exposing unrelated fields', () => {
 const refs = references({email:'private', media:[{rawKey:'source.jpg', image:{url:'https://cdn/current.jpg'}}]});
 assert.equal(refs.length,1); assert.equal(refs[0].sourceKey,'source.jpg');
 assert.equal(refs[0].path,'.media.0'); assert.equal(JSON.stringify(refs).includes('private'),false);
});
test('requires a genuine larger source with matching aspect and no unknown crop', () => {
 const source={width:200,height:100,sha256:'a'}, current={width:100,height:50,sha256:'b'};
 assert.equal(eligibility(source,current,null),'larger-retained-source');
 assert.equal(eligibility(source,current,{left:1}),'crop-must-be-preserved');
 assert.equal(eligibility(null,current,null),'no-retained-original');
 assert.equal(eligibility({...source,sha256:'b'},current,null),'already-best-retained-source');
 assert.equal(eligibility(source,{...current,height:100},null),'no-proven-quality-recovery');
});
