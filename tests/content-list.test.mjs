import test from 'node:test';
import assert from 'node:assert/strict';
import {contentList,listDate,waypointCount} from '../public/content-list.js';

test('content filters combine and sorting preserves the source collection',()=>{
  const items=[
    {name:'Lake 10',folder:'East',notes:'Pines',startedAt:'2026-11-25',updatedAt:'2026-12-01',distance:300},
    {name:'Lake 2',folder:'West',notes:'Pines',startedAt:'2026-11-28',updatedAt:'2026-11-29',distance:100},
    {name:'Ridge',folder:'East',updatedAt:'2026-01-01'}
  ];
  const names=options=>contentList(items,options).map(i=>i.name);
  assert.deepEqual(names({activity:true}),['Lake 2','Lake 10','Ridge']);
  assert.deepEqual(names({}),['Lake 10','Lake 2','Ridge']);
  assert.deepEqual(names({sort:'name'}),['Lake 2','Lake 10','Ridge']);
  assert.deepEqual(names({sort:'distance'}),['Lake 10','Lake 2','Ridge']);
  assert.deepEqual(names({folder:'West',search:' PINE '}),['Lake 2']);
  assert.deepEqual(names({folder:'West',search:'ridge'}),[]);
  assert.equal(items[0].name,'Lake 10');
});

test('local copies and drafts stay first under every route sort',()=>{
  const saved={name:'A',updatedAt:'2026-12-01',distance:50};
  const copy={name:'Your previous changes'},draft={name:'Z',draft:true,updatedAt:'2026-10-01'};
  for(const sort of ['date','name','distance']){
    assert.deepEqual(contentList([saved,copy,draft],{sort}),[copy,draft,saved]);
  }
});

test('distance sort keeps unavailable distances last in their original order',()=>{
  const hikes=[NaN,30,undefined,0,100,null].map((distance,id)=>({id,distance}));
  assert.deepEqual(contentList(hikes,{activity:true,sort:'distance'}).map(h=>h.id),[4,1,3,0,2,5]);
});

test('list subtitles omit missing waypoint counts and dates already in the title',()=>{
  const day=new Date(2026,10,28,12);
  for(const title of [day.toLocaleDateString(),day.toLocaleDateString(undefined,{dateStyle:'medium'}),
    day.toLocaleDateString(undefined,{month:'numeric',day:'numeric'}),'2026-11-28']){
    assert.equal(listDate('Hike · '+title,day),'');
  }
  assert.equal(listDate('Hike · 2025-11-28',day),day.toLocaleDateString());
  assert.equal(listDate('Lake trail',day),day.toLocaleDateString());
  assert.equal(listDate('Lake trail',null),'');
  assert.equal(waypointCount(), '');assert.equal(waypointCount([]),'');
  assert.equal(waypointCount([{}]),'1 waypoint');assert.equal(waypointCount([{},{}]),'2 waypoints');
});
