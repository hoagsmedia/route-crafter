import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';

test('map and route endpoints share the local spring file and tiled gauge cache',async t=>{
  const root=mkdtempSync(join(tmpdir(),'route-water-api-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  Object.assign(process.env,{AUTH_MODE:'development',DATA_DIR:root,HOST:'127.0.0.1',PROXY_PORT:'',SOCKET_PATH:'',
    USGS_SPRINGS:join(root,'springs.geojson'),RIDB_WATER:join(root,'water.geojson'),LIDAR_URLS:'',TRAILS_URL:''});
  const coordinates=[-119.005,37.005];
  for(const [file,id,name] of [[process.env.USGS_SPRINGS,'usgs-1','Pine Spring'],[process.env.RIDB_WATER,'ridb-1','Pine Camp']]){
    writeFileSync(file,JSON.stringify({features:[{geometry:{type:'Point',coordinates},properties:{id,name}}]}));
  }
  const fixture=readFileSync(new URL('./fixtures/usgs/nwis.json',import.meta.url),'utf8');
  t.mock.method(Date,'now',()=>Date.parse('2026-06-01T16:20Z'));
  const fetch=t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(new URL(url).origin,'https://waterservices.usgs.gov');return new Response(fixture);
  });
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const request=await openPlanner();
  t.mock.timers.tick(2000);
  for(const file of [process.env.USGS_SPRINGS,process.env.RIDB_WATER])writeFileSync(file,'{"features":[]}');
  const bbox='west=-119.009&south=37.001&east=-119.001&north=37.009';
  const get=async(path,body)=>{
    const res=await request(path,body);assert.equal(res.status,200);return JSON.parse(res.bytes);
  };
  const local=await get('/api/water-sources?'+bbox);
  assert.deepEqual(local.sources.map(w=>[w.id,w.sure]),[['ridb-1',false]]);
  assert.equal(fetch.mock.callCount(),0);
  const zoomedOut=await get('/api/water-sources?'+bbox+'&sources=ridb,usgs,flow&zoom=11.99');
  assert.deepEqual(zoomedOut.sources.map(w=>w.id),['usgs-1']);assert.equal(fetch.mock.callCount(),0);
  const cold=await get('/api/water-sources?'+bbox+'&sources=usgs,flow');
  assert.deepEqual(cold.sources.map(w=>w.id),['usgs-1']);assert.ok(!cold.partial&&cold.flowPending);
  await get('/api/water-sources?'+bbox+'&sources=flow');
  const map=await get('/api/water-sources?'+bbox+'&sources=usgs,flow');
  const route=await get('/api/water-along',{sources:'usgs,flow',points:[{lat:37.005,lng:-119.006},{lat:37.005,lng:-119.004}]});
  assert.equal(fetch.mock.callCount(),1);
  for(const result of [map,route])assert.deepEqual(result.sources.map(w=>[w.kind,w.sure]),[['spring',false],['gauge',false]]);
  assert.ok(route.sources.every(w=>w.along>0&&w.along<route.total));
  for(const source of ['ridb','usgs','osm','flow']){
    const wide=await request('/api/water-sources?west=-120&south=36&east=-116.99&north=37&sources='+source);
    assert.equal(wide.status,400);assert.match(wide.bytes.toString(),/Zoom in/);
  }
  assert.equal((await request('/api/water-sources?west=-120&south=36&east=-119&north=37&sources=flow')).status,400);
  assert.equal(fetch.mock.callCount(),1);
  t.mock.timers.tick(60000);
  assert.deepEqual((await get('/api/water-sources?'+bbox+'&sources=ridb,usgs')).sources,[]);
});
