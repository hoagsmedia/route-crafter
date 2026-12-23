import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {seasonWindow,recentWindow,parseWindow} from '../public/season-window.js';
import {seasonSearch,seasonImagery,seasonTileURL} from '../lib/season-imagery.mjs';

test('Hike Season: the hike date’s window in the most recent years it has fully passed',()=>{
  // The spec's example: a Dec 18, 2026 hike planned on Dec 20, 2026 looks at mid-December 2023–2025.
  const w=seasonWindow('2026-12-18T16:51:00Z','2026-12-20');
  assert.equal(w.key,'season-2025-12-16');
  assert.deepEqual(w.ranges,[['2025-12-01','2025-12-31'],['2024-12-01','2024-12-31'],['2023-12-01','2023-12-31']]);
  assert.equal(w.label,'Typical snow · Dec 1–31 · 2023–25');
  // A summer hike next year still uses last summer; a date already well past uses its own year.
  assert.equal(seasonWindow('2027-07-04','2026-12-20').key,'season-2026-07-01');
  assert.equal(seasonWindow('2026-08-05','2026-12-20').key,'season-2026-08-01');
  // Snapping: the 24th onward is the next month's 1st (across a year end too).
  assert.equal(seasonWindow('2026-12-28','2027-03-01').key,'season-2027-01-01');
  assert.equal(seasonWindow('2026-01-12','2026-12-20').key,'season-2026-01-16');
  assert.match(seasonWindow('2026-12-28','2027-03-01').label,/Dec 17 – Jan 16 · 2025–27/);
});

test('Recent: the 30 days before this week’s Monday, keyed by the Monday',()=>{
  const w=recentWindow('2026-12-20');// a Sunday
  assert.equal(w.key,'recent-2026-12-14');assert.deepEqual(w.ranges,[['2026-11-14','2026-12-20']]);assert.equal(w.label,'Recent · last 30 days');
});

test('the server accepts only real windows, never arbitrary dates',()=>{
  for(const bad of ['season-2026-12-16','season-2025-12-17','season-2025-02-30','season-2017-06-01','recent-2026-12-15','recent-2026-11-02','../x','season-2025-12-16/../a',''])
    assert.equal(parseWindow(bad,'2026-12-20'),null,bad);
  const now=()=>Date.parse('2026-12-20T12:00:00Z');
  assert.throws(()=>seasonSearch('season-2026-12-16',now),{status:400});
  const s=seasonSearch('season-2025-12-16',now);
  assert.deepEqual(s.sortby,[{field:'eo:cloud_cover',direction:'asc'}]);
  assert.deepEqual(s.filter.args[1],{op:'<=',args:[{property:'eo:cloud_cover'},25]});
  assert.equal(s.filter.args[2].args.length,3);
  assert.deepEqual(seasonSearch('recent-2026-12-14',now).sortby,[{field:'datetime',direction:'desc'}]);
  const u=new URL(seasonTileURL('pc1.x',13,1403,3200));assert.equal(u.searchParams.get('collection'),'sentinel-2-l2a');assert.equal(u.searchParams.get('format'),'webp');
  assert.deepEqual(u.searchParams.getAll('assets'),['B04','B03','B02']);assert.equal(u.searchParams.get('rescale'),'1000,5000');
});

test('dated tiles are cached per window, and a window with no clear scene is remembered as no tile',async()=>{
  const webp=Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WEBPVP8 '),Buffer.alloc(16)]);
  const calls={register:[],tiles:0};
  const fetcher=async(url,opts)=>{if(url.endsWith('/mosaic/register')){const body=JSON.parse(opts.body);calls.register.push(body.sortby[0].field);return {ok:true,status:200,json:async()=>({searchid:'pc1.'+calls.register.length})};}
    calls.tiles++;if(url.includes('/14/'))return {ok:false,status:404,text:async()=>'No assets found'};return {ok:true,status:200,arrayBuffer:async()=>webp};};
  const s=seasonImagery(new DatabaseSync(':memory:'),{fetcher,now:()=>Date.parse('2026-12-20T12:00:00Z')});
  assert.equal((await s.tile(13,1403,3200,'season-2025-12-16')).type,'image/webp');
  await s.tile(13,1403,3200,'season-2025-12-16');assert.equal(calls.tiles,1);
  assert.ok(s.store.get('raw1/season-2025-12-16/13/1403/3200'),'cache key carries the rendering style');
  await s.tile(13,1403,3200,'recent-2026-12-14');assert.equal(calls.tiles,2);assert.deepEqual(calls.register,['eo:cloud_cover','datetime']);
  assert.equal(await s.tile(14,2806,6400,'season-2025-12-16'),null);
  await assert.rejects(()=>s.tile(13,1403,3200,'season-2030-01-01'),{status:400});
  await assert.rejects(()=>s.tile(16,1,1,'season-2025-12-16'),/Invalid imagery tile/);
});
