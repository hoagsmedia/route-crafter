import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openPlanner} from './support/planner.mjs';
import {geonamesCategory,ridbCategory,tileCategory,rankSuggestions,suggestRows,tileSuggestions,matchScore,normalize,ICONS,CATEGORIES} from '../public/search-suggest.js';
import {suggestQuery,suggestPlaces,geocodeSuggestions} from '../lib/search-suggest.mjs';

const P=s=>new URLSearchParams(s);
const point=(lng,lat,properties)=>({type:'Feature',geometry:{type:'Point',coordinates:[lng,lat]},properties});

test('every category has a label and an icon',()=>{
  for(const c of Object.keys(CATEGORIES))assert.ok(ICONS[c],c);
  assert.deepEqual(Object.keys(CATEGORIES).sort(),['campground','coordinates','national-park','other','park','peak','place','ranger','trail','trailhead','water','wilderness']);
});

test('query validation: 2 to 100 characters, and a centre is both coordinates or none',()=>{
  assert.throws(()=>suggestQuery(P('q=a')),/2 to 100/);
  assert.throws(()=>suggestQuery(P('q=%20%20x%20')),/2 to 100/);
  assert.throws(()=>suggestQuery(P('q='+'x'.repeat(101))),/2 to 100/);
  assert.throws(()=>suggestQuery(P('q=half&lat=37')),/centre/);
  assert.throws(()=>suggestQuery(P('q=half&lat=95&lng=0')),/centre/);
  assert.throws(()=>suggestQuery(P('q=half&lat=abc&lng=0')),/centre/);
  assert.deepEqual(suggestQuery(P('q=%20Half%20')),{q:'Half',center:null});
  assert.deepEqual(suggestQuery(P('q=Half&lat=37.7&lng=-119.5')),{q:'Half',center:{lat:37.7,lng:-119.5}});
});

test('categories: Open-Meteo feature codes, Recreation.gov records, map tile kinds, and names that say more',()=>{
  assert.equal(geonamesCategory('PK','Half Dome'),'peak');
  assert.equal(geonamesCategory('MT','Mount Whitney'),'peak');
  assert.equal(geonamesCategory('LK','Tenaya Lake'),'water');
  assert.equal(geonamesCategory('RSV','Hetch Hetchy Reservoir'),'water');
  assert.equal(geonamesCategory('PPLA2','Bishop'),'place');
  assert.equal(geonamesCategory('PRK','Yosemite National Park'),'national-park');
  assert.equal(geonamesCategory('PRK','Castle Rock State Park'),'park');
  assert.equal(geonamesCategory('RESF','Ansel Adams Wilderness'),'wilderness');
  assert.equal(geonamesCategory('PPL','Wilderness'),'place');// a town keeps its kind whatever its name
  assert.equal(geonamesCategory('TRL','Mist Trail'),'trail');
  assert.equal(geonamesCategory('HTL','Ahwahnee'),'other');
  assert.equal(geonamesCategory(undefined,'x'),'other');
  assert.deepEqual(ridbCategory({kind:'facility',type:'Campground',name:'Upper Pines'}),{category:'campground'});
  assert.deepEqual(ridbCategory({kind:'facility',type:'Facility',name:'Wawona Ranger Station'}),{category:'ranger'});
  assert.deepEqual(ridbCategory({kind:'facility',type:'Facility',name:'Cottonwood Lakes Trailhead'}),{category:'trailhead'});
  assert.deepEqual(ridbCategory({kind:'facility',type:'Facility',name:'Pacific Crest Trail'}),{category:'trail'});
  assert.deepEqual(ridbCategory({kind:'facility',type:'Permit',name:'Whitney Lottery'}),{category:'other',kind:'Permit'});
  assert.deepEqual(ridbCategory({kind:'recarea',name:'Inyo National Forest'}),{category:'park',kind:'Recreation area'});
  assert.deepEqual(ridbCategory({kind:'permit-entrance',name:'JM39'}),{category:'trailhead',kind:'Permit entry point'});
  assert.equal(tileCategory('pois',{kind:'peak',name:'Clouds Rest'}),'peak');
  assert.equal(tileCategory('pois',{kind:'national_park',name:'Yosemite'}),'national-park');
  assert.equal(tileCategory('trails',{name:'John Muir Trail'}),'trail');
  assert.equal(tileCategory('trails',{kind:'parking',name:'John Muir Trail Parking'}),'other');
  assert.equal(tileCategory('water',{kind:'lake',name:'Mono Lake'}),'water');
  assert.equal(tileCategory('pois',{kind:'protected_area',name:'Hoover Wilderness'}),'wilderness');
});

test('match quality: whole name, leading, word start, every word, inside',()=>{
  const m=(name,q)=>matchScore(normalize(name),normalize(q));
  assert.equal(m('Half Dome','half dome'),0);
  assert.equal(m('Half Dome','Half'),1);
  assert.equal(m('North Dome','dome'),2);
  assert.equal(m('Upper Yosemite Fall','yos fall'),3);
  assert.equal(m('Kearsarge','sarge'),4);
  assert.equal(m('Kearsarge','dome'),-1);
  assert.equal(normalize('Mount Ritter'),normalize('Mt. Ritter'));
  assert.equal(normalize('Réservoir'),'reservoir');
});

test('ranking: better matches first, then nearer; near-identical names within 1 km merge',()=>{
  const center={lat:37.75,lng:-119.55};
  const items=[
    {name:'Domeland Wilderness',lat:35.9,lng:-118.2,category:'wilderness'},// leading match, far
    {name:'North Dome',lat:37.77,lng:-119.56,category:'peak'},// word match, near
    {name:'Dome',lat:40,lng:-100,category:'place'},// exact, far
    {name:'Sentinel Dome',lat:37.71,lng:-119.58,category:'other'},
    {name:'Sentinel Dome',lat:37.712,lng:-119.584,category:'peak',source:'map'},// same place, more specific
    {name:'Sentinel Dome',lat:39,lng:-120,category:'peak'},// same name, elsewhere: kept
    {name:'Unrelated',lat:37.75,lng:-119.55,category:'other'},
    {name:'Kuppel',lat:37.75,lng:-119.55,category:'other',fuzzy:true},// the provider's own (fuzzy) match: last
    {name:'Broken',lat:NaN,lng:0}];
  const out=rankSuggestions(items,'dome',center);
  // Exact and leading matches share the first tier, nearer first; then word matches, nearer first; then fuzzy.
  assert.deepEqual(out.map(o=>o.name),['Domeland Wilderness','Dome','North Dome','Sentinel Dome','Sentinel Dome','Kuppel']);
  assert.equal(out[3].category,'peak');// merged twin took the more specific category
  assert.equal(out[4].lat,39);
  assert.ok(out.every(o=>Number.isInteger(o.distance)));
  assert.equal(rankSuggestions(items,'dome',center,2).length,2);
  assert.deepEqual(rankSuggestions(items,'  ',center),[]);
  assert.equal(rankSuggestions([{name:'X',lat:0,lng:0,category:'<img>'}],'x',null)[0].category,'other');
});

test('rows by height: about 40% of the visible height less the box, 3 to 8, never more than fit',()=>{
  assert.equal(suggestRows({height:1000,top:76,row:52}),6);// desktop
  assert.equal(suggestRows({height:1600,top:76,row:52}),8);// tall screen: at most 8
  assert.equal(suggestRows({height:750,top:110,row:58}),4);// phone, keyboard down
  assert.equal(suggestRows({height:400,top:110,row:58}),3);// keyboard up: at least 3
  assert.equal(suggestRows({height:260,top:110,row:58}),2);// landscape with keyboard: only what fits
  assert.equal(suggestRows({height:120,top:110,row:58}),1);
  assert.equal(suggestRows({height:0}),3);
});

test('map tile names: filtered by the query, capped, one per name and category, nearest piece kept',()=>{
  const calls=[];const feats={
    pois:[{properties:{kind:'peak',name:'Half Dome'},geometry:{type:'Point',coordinates:[-119.53,37.746]}}],
    trails:[{properties:{name:'Half Dome Trail'},geometry:{type:'LineString',coordinates:[[-119.6,37.7],[-119.59,37.71],[-119.58,37.72]]}},
      {properties:{name:'Half Dome Trail'},geometry:{type:'LineString',coordinates:[[-119.54,37.74],[-119.535,37.745]]}}]};
  const ml={getSource:id=>id==='protomaps'||id==='rctrails',querySourceFeatures:(src,{sourceLayer,filter})=>{calls.push([src,sourceLayer,JSON.stringify(filter)]);return feats[sourceLayer]||[];}};
  const out=tileSuggestions([ml,null],'Half D',{center:{lat:37.746,lng:-119.533}});
  assert.ok(calls.every(c=>c[2].includes('"half d"')));
  assert.deepEqual(out.map(o=>[o.name,o.category]),[['Half Dome','peak'],['Half Dome Trail','trail']]);
  assert.equal(out[1].lng,-119.535);
  assert.deepEqual(tileSuggestions([ml],'h'),[]);
  assert.equal(tileSuggestions([ml],'half',{cap:1}).length,1);
  const broken={getSource:()=>true,querySourceFeatures:()=>{throw Error('style not loaded');}};
  assert.deepEqual(tileSuggestions([broken],'half'),[]);
});

test('suggestions merge local places with geocoding, and stay local when the provider is down',async()=>{
  const recgov={points:[{kind:'recarea',id:'1',name:'Inyo National Forest',lat:37.3,lng:-118.6},
    {kind:'facility',id:'2',recarea:'1',type:'Facility',name:'Cottonwood Lakes Trailhead',lat:36.45,lng:-118.17},
    {kind:'facility',id:'3',recarea:'1',type:'Campground',name:'Cottonwood Pass Campground',lat:36.45,lng:-118.21}]};
  const wilderness={areas:[{name:'Golden Trout Wilderness',state:'CA',box:[-118.5,36.1,-118.0,36.5]}]};
  const geocode=async q=>[{name:'Cottonwood',latitude:36.4,longitude:-118.0,feature_code:'PPL',admin1:'California',country_code:'US'},{name:'<b>x',latitude:'1',longitude:2}];
  const r=await suggestPlaces(P('q=cotton&lat=36.45&lng=-118.17'),{recgov,wilderness,geocode});
  assert.deepEqual(r.results.map(x=>[x.name,x.category]),[['Cottonwood Lakes Trailhead','trailhead'],['Cottonwood Pass Campground','campground'],['Cottonwood','place']]);
  assert.equal(r.results[0].region,'Inyo National Forest');assert.equal(r.results[2].region,'California, US');
  assert.equal(r.partial,undefined);
  const down=await suggestPlaces(P('q=golden'),{recgov,wilderness,geocode:async()=>{throw Error('down');}});
  assert.deepEqual(down.results.map(x=>[x.name,x.category,x.region]),[['Golden Trout Wilderness','wilderness','CA']]);
  assert.equal(down.partial,true);
  assert.deepEqual(geocodeSuggestions(null),[]);
});

test('named trails from the trail service join the suggestions; an unavailable service just adds none',async()=>{
  const geocode=async()=>[];
  let asked;
  const trails=async(q,center)=>{asked={q,center};return [{name:'High Sierra Trail',lat:36.57,lng:-118.6,bbox:[-118.8,36.5,-118.29,36.6],lengthKm:77,source:'osm'},{name:'',lat:1,lng:2},{name:'Bad',lat:'x',lng:2}];};
  const r=await suggestPlaces(P('q=high sierra trail&lat=36.6&lng=-118.2'),{geocode,trails});
  assert.deepEqual(asked,{q:'high sierra trail',center:{lat:36.6,lng:-118.2}});
  assert.equal(r.results.length,1);
  const {distance,...first}=r.results[0];assert.ok(distance>0);
  assert.deepEqual(first,{name:'High Sierra Trail',lat:36.57,lng:-118.6,category:'trail',region:'',bbox:[-118.8,36.5,-118.29,36.6],lengthKm:77});
  const none=await suggestPlaces(P('q=high sierra'),{geocode,trails:async()=>{throw Error('404');}});
  assert.deepEqual(none.results,[]);assert.equal(none.partial,undefined);
});

test('GET /api/search/suggest validates input and answers local places',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rc-suggest-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const trails=join(dir,'trails.geojson');
  writeFileSync(trails,JSON.stringify({type:'FeatureCollection',features:[point(-119.6,37.73,{kind:'facility',id:'9',type:'Facility',name:'Glacier Point Trailhead'})]}));
  Object.assign(process.env,{DATA_DIR:dir,AUTH_MODE:'development',HOST:'127.0.0.1',PROXY_PORT:'',SOCKET_PATH:'',TRAILS_URL:'',RIDB_TRAILS:trails,WILDERNESS_FILE:join(dir,'none.geojson')});
  // No network in tests: the provider answers nothing.
  t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({}),{status:200,headers:{'content-type':'application/json'}}));
  const request=await openPlanner();
  for(const bad of ['q=g','q=glacier&lat=1','q=glacier&lat=91&lng=0']){
    const res=await request('/api/search/suggest?'+bad);assert.equal(res.status,400,bad);}
  const res=await request('/api/search/suggest?q=glacier&lat=37.7&lng=-119.6');assert.equal(res.status,200);
  const body=JSON.parse(res.bytes);
  assert.deepEqual(body.results.map(r=>[r.name,r.category]),[['Glacier Point Trailhead','trailhead']]);
});

test('coordinates typed into search, in common formats', async () => {
  const {parseCoordinates:p}=await import('../public/search-suggest.js');
  const near=(r,lat,lng)=>assert.ok(r&&Math.abs(r.lat-lat)<1e-5&&Math.abs(r.lng-lng)<1e-5,JSON.stringify(r));
  near(p('37.12788° N, 118.42953° W'),37.12788,-118.42953);
  near(p('37.12788, -118.42953'),37.12788,-118.42953);
  near(p('37.12788 -118.42953'),37.12788,-118.42953);
  near(p('N37.12788 W118.42953'),37.12788,-118.42953);
  near(p('118.42953W 37.12788N'),37.12788,-118.42953);
  near(p('37°07\'40.4"N 118°25\'46.3"W'),37+7/60+40.4/3600,-(118+25/60+46.3/3600));
  near(p('33.9° S, 151.2° E'),-33.9,151.2);
  // Straight copy/paste from map apps (Alex: Google's "(35.5422573, -116.1634503)" failed).
  for(const t of ['(35.5422573, -116.1634503)','35.5422573,-116.1634503','[35.5422573, -116.1634503]','35.5422573, -116.1634503.',
    'Lat: 35.5422573, Long: -116.1634503','35.5422573 −116.1634503','35.5422573 -116.1634503','35,5422573 -116,1634503',
    'https://www.google.com/maps/place/x/@35.5,-116.1,17z/data=!3m1!4b1!4m4!3m3!8m2!3d35.5422573!4d-116.1634503',
    'https://www.google.com/maps/@35.5422573,-116.1634503,15z','https://www.google.com/maps/search/?api=1&query=35.5422573,-116.1634503',
    'https://maps.apple.com/?ll=35.5422573,-116.1634503&q=Dropped%20Pin','https://maps.apple.com/place?coordinate=35.5422573,-116.1634503',
    'https://www.openstreetmap.org/?mlat=35.5422573&mlon=-116.1634503#map=15/35.54/-116.16','https://www.openstreetmap.org/#map=15/35.5422573/-116.1634503',
    'https://caltopo.com/map.html#ll=35.5422573,-116.1634503&z=14','geo:35.5422573,-116.1634503?z=14'])near(p(t),35.5422573,-116.1634503);
  for(const t of ["N 35° 32.535' W 116° 09.807'",'N35 32.535 W116 09.807',"35°32'32.1\"N 116°09'48.4\"W",'35°32′32.1″ N  116°09′48.4″ W'])
    assert.ok(Math.abs(p(t).lat-35.54225)<1e-4&&Math.abs(p(t).lng+116.16345)<1e-4,t);
  assert.equal(p('https://example.com/foo'),null);
  assert.equal(p('Long Lake'),null);
  assert.equal(p('Half Dome'),null);
  assert.equal(p('Highway 395'),null);
  assert.equal(p('37.1 N, 38.2 N'),null);
  assert.deepEqual(p('95, 10'),{error:'Those coordinates are off the map.'});
});

test('lakes: "lake" lists every lake nearest the selected trail first; named lakes still match by name', async () => {
  const {isLakeQuery,nearLine,nearestFirst,rankSuggestions}=await import('../public/search-suggest.js');
  assert.ok(isLakeQuery('Lakes')&&isLakeQuery(' lake ')&&isLakeQuery('ponds'));assert.ok(!isLakeQuery('Lion Lake')&&!isLakeQuery('lakeview'));
  const trail=[{lat:36.55,lng:-118.75},{lat:36.55,lng:-118.65},{lat:36.55,lng:-118.55}],far=nearLine(trail);
  const lakes=[{name:'Far Lake',lat:36.70,lng:-118.65},{name:'Near Lake',lat:36.552,lng:-118.56},{name:'Mid Lake',lat:36.6,lng:-118.74},
    {name:'Near Lake',lat:36.5521,lng:-118.5601},{name:'Nowhere',lat:NaN,lng:0}];
  const out=nearestFirst(lakes,far);
  assert.deepEqual(out.map(l=>l.name),['Near Lake','Mid Lake','Far Lake'],'nearest the line (not its middle), each once');
  assert.ok(out[0].distance<1000&&out.every(l=>l.category==='water'));
  // Ordered by the whole line: a lake by the trail's far end beats one nearer its middle point but off the line.
  const named=rankSuggestions([{name:'Lion Lake',lat:36.62,lng:-118.65,category:'water'},{name:'Lion Lake',lat:36.552,lng:-118.56,category:'water'}],'lion',{lat:36.55,lng:-118.65},8,far);
  assert.equal(named[0].lat,36.552);
});

test('lakes endpoint input: a point or an area, never a huge one', async () => {
  const {lakesQuery,boxTiles,isLake}=await import('../lib/lakes.mjs');
  assert.ok(isLake({kind:'water',name:'Lion Lake'})&&isLake({kind:'mud',name:'Silurian Lake'}),'open water and dry lakes');
  assert.ok(!isLake({kind:'mud',name:'Devils Flat'})&&!isLake({kind:'information',name:'Lake View Center'})&&!isLake({kind:'water'}));
  const q=s=>lakesQuery(new URLSearchParams(s));
  assert.ok(q('lat=36.5&lng=-118.6').box.n>36.6);
  assert.equal(q('s=36.5&w=-118.8&n=36.6&e=-118.5&q=lion').q,'lion');
  for(const bad of ['','lat=95&lng=0','s=36.6&w=-118.8&n=36.5&e=-118.5','lat=abc&lng=1'])assert.throws(()=>q(bad),bad);
  assert.equal(boxTiles({s:30,w:-120,n:40,e:-110},13),null);
  assert.ok(boxTiles({s:36.5,w:-118.7,n:36.6,e:-118.5},13).length<=64);
});
