import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';
import {Terrain} from '../lib/terrain.mjs';
import {TrailTiles} from '../lib/trailtiles.mjs';
import {BasemapAssets} from '../lib/assets.mjs';
import {Imagery} from '../lib/imagery.mjs';

test('map responses validate by content and keep mutable sources and temporary terrain on finite lifetimes',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-headers-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'development',HOST:'127.0.0.1',PROXY_PORT:'',SOCKET_PATH:'',TRAILS_URL:'',LIDAR_URLS:'http://localhost:8000'});
  const request=await openPlanner();let bytes=Buffer.from('survey one'),source='full';
  t.mock.method(Terrain.prototype,'tileInfo',async()=>({bytes,source}));
  t.mock.method(Imagery.prototype,'tile',async()=>({body:bytes,type:'image/webp'}));
  t.mock.method(TrailTiles.prototype,'tile',async()=>bytes);
  t.mock.method(BasemapAssets.prototype,'get',async()=>({body:bytes,type:'image/png'}));
  const dem='/api/terrain-tile/16/11470/26407.png',tile=await request(dem);
  assert.ok(tile.headers['Cache-Control'].split(', ').includes('max-age=2592000'));
  for(const path of [dem,'/api/trails/13/1/1.mvt','/api/trails/outline.json','/api/imagery-tile/13/1/1.webp']){
    const res=await request(path);assert.match(res.headers['Cache-Control'],/private, max-age=\d+, stale-while-revalidate=\d+/);
    const same=await request(path,null,{'if-none-match':res.headers.ETag});assert.equal(same.status,304);assert.equal(same.bytes.length,0);
  }
  assert.equal(tile.headers['X-Terrain-Mended'],'1');bytes=Buffer.from('survey two');
  const changed=await request(dem,null,{'if-none-match':tile.headers.ETag});assert.equal(changed.status,200);assert.notEqual(changed.headers.ETag,tile.headers.ETag);
  for(source of ['retry','model']){
    const temp=await request(dem,null,{'if-none-match':changed.headers.ETag});
    assert.equal(temp.status,200);assert.equal(temp.headers['X-Terrain-Stopgap'],'1');assert.equal(temp.headers['Cache-Control'],'private, max-age=5');
  }
  assert.match((await request('/api/basemap-assets/sprites/v4/light.png')).headers['Cache-Control'],/max-age=31536000, immutable/);
  for(const path of ['/api/session','/api/activities','/api/routes'])assert.doesNotMatch((await request(path)).headers['Cache-Control'],/immutable|max-age|stale-while-revalidate/);
});
