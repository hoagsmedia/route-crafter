import {test} from 'node:test';
import assert from 'node:assert/strict';
import {watchTwin,withTwinTrack} from '../public/geo.js';

const at=(lat,lng,time)=>({lat,lng,time});
const phone={id:'p1',source:'ios',name:'Cañon Street',notes:'nice',routeId:'r1',startedAt:'2026-11-21T20:50:00Z',endedAt:'2026-11-21T22:30:00Z',updatedAt:'x',
  assumed:[{from:1,to:2,source:'straight'}],points:[at(32.7247,-117.2312,'2026-11-21T20:50:00Z'),at(32.73,-117.24,'2026-11-21T22:30:00Z')]};
const watch={id:'health-W',source:'healthkit',name:'Apple Watch hike',startedAt:'2026-11-21T20:49:30Z',endedAt:'2026-11-21T22:31:00Z',distance:9800,
  pauses:[{from:'2026-11-21T21:40:00Z',to:'2026-11-21T21:45:00Z'}],points:[at(32.72471,-117.23121,'2026-11-21T20:49:30Z'),at(32.72472,-117.23122,'2026-11-21T20:49:31Z'),at(32.72473,-117.23123,'2026-11-21T20:49:32Z'),at(32.7301,-117.2401,'2026-11-21T22:31:00Z')]};

test('the Watch recording of the same hike is found; others are not',()=>{
  assert.equal(watchTwin(phone,[phone,watch]),watch);
  assert.equal(watchTwin(phone,[{...watch,startedAt:'2026-11-21T22:00:00Z'}]),null,'covers too little of the hike');
  assert.equal(watchTwin(phone,[{...watch,points:[at(32.8,-117.1,'2026-11-21T20:49:30Z'),watch.points[1]]}]),null,'started elsewhere');
  assert.equal(watchTwin(watch,[phone,watch]),null,'a Watch hike has no twin to swap in');
  assert.equal(watchTwin(phone,[{...watch,sharedBy:'friend'}]),null,'someone else’s hike');
  assert.equal(watchTwin(phone,[{...watch,endedAt:'2026-11-22T02:00:00Z'}]),null,'a much longer workout is another outing');
  assert.equal(watchTwin(phone,[{...watch,points:[watch.points[0],watch.points.at(-1)]}]),null,'sparse GPS (another app writing to Health) is no better');
});

test('the phone hike takes the Watch track and keeps its own name, notes and route',()=>{
  const now=new Date('2026-11-22T00:00:00Z'),out=withTwinTrack(phone,watch,now);
  assert.equal(out.points,watch.points);assert.deepEqual(out.pauses,watch.pauses);
  assert.equal(out.startedAt,watch.startedAt);assert.equal(out.endedAt,watch.endedAt);
  assert.equal(out.name,'Cañon Street');assert.equal(out.notes,'nice');assert.equal(out.routeId,'r1');assert.equal(out.id,'p1');assert.equal(out.source,'ios');
  assert.equal(out.assumed,undefined);assert.deepEqual(withTwinTrack(phone,{...watch,assumed:[{from:1,to:2,source:'trails'}]}).assumed,[{from:1,to:2,source:'trails'}]);assert.equal(out.updatedAt,undefined);assert.equal(out.trimmedAt,now.toISOString());assert.equal(out.watchTrack,watch.id);
});

test('the merge marker survives the server for a Health workout id (health- plus a UUID, 43 characters)',async()=>{
  const {validateDocument}=await import('../lib/geo.mjs'),id='health-'+'0123ABCD-4567-89EF-0123-456789ABCDEF';
  assert.equal(validateDocument(withTwinTrack(phone,{...watch,id}),true).watchTrack,id);
});
