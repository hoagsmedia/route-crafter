import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RecGov} from '../lib/recgov.mjs';

const feature=(lng,lat,props)=>({type:'Feature',geometry:lng==null?null:{type:'Point',coordinates:[lng,lat]},properties:props});
test('Recreation.gov places: within the view, located only, refused when zoomed out, reread when the file changes',()=>{
  const dir=mkdtempSync(join(tmpdir(),'recgov-')),file=join(dir,'trails.geojson');
  try{
    const missing=new RecGov(join(dir,'none.geojson'));assert.equal(missing.within([-120,37,-119,38]).available,false);
    writeFileSync(file,JSON.stringify({type:'FeatureCollection',features:[
      feature(-119.5,37.7,{kind:'facility',id:'1',name:'Lake Trailhead',type:'Facility',activities:['HIKING'],description:'x'.repeat(2000)}),
      feature(-119.6,37.8,{kind:'facility',id:'2',name:'Pines',type:'Campground',activities:[]}),
      feature(-119.4,37.6,{kind:'permit-entrance',id:'9',name:'Gate',facility:'445859',permit:'Wilderness'}),
      feature(null,null,{kind:'recarea',id:'5',name:'No location'}),
      feature(-100,40,{kind:'recarea',id:'6',name:'Far away'})]}));
    const r=new RecGov(file),got=r.within([-120,37,-119,38]);
    assert.equal(got.available,true);assert.deepEqual(got.points.map(p=>p.name).sort(),['Gate','Lake Trailhead','Pines']);
    const byId=Object.fromEntries(got.points.map(p=>[p.id,p]));
    assert.ok(byId['1'].description.length<=361&&byId['1'].description.endsWith('…'));
    assert.equal(byId['2'].url,'https://www.recreation.gov/camping/campgrounds/2');
    assert.equal(byId['9'].url,'https://www.recreation.gov/permits/445859/registration/detailed-availability');
    assert.equal(byId['1'].url,'');
    assert.throws(()=>r.within([-122,36,-119,38]),/Zoom in/);
    assert.throws(()=>r.within([-119,37,-120,38]),/Invalid/);
    writeFileSync(file,JSON.stringify({type:'FeatureCollection',features:[feature(-119.5,37.7,{kind:'recarea',id:'7',name:'Valley'})]}));
    utimesSync(file,new Date(),new Date(Date.now()+5000));
    assert.deepEqual(r.within([-120,37,-119,38]).points.map(p=>[p.name,p.url]),[['Valley','https://www.recreation.gov/gateways/7']]);
    assert.equal(r.within([-120,37,-119,38],'permit-entrance').available,false,'a facility-only export cannot check entry trailheads');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('Recreation.gov: the 400-place limit counts only the kinds asked for',()=>{
  const dir=mkdtempSync(join(tmpdir(),'recgov-')),file=join(dir,'trails.geojson');
  try{
    const feats=[...Array.from({length:400},(_,i)=>feature(-119.5+i*1e-4,37.7,{kind:'facility',id:String(i),name:'F'+i})),
      feature(-119.4,37.6,{kind:'permit-entrance',id:'p1',name:'Entry',facility:'1'})];
    writeFileSync(file,JSON.stringify({type:'FeatureCollection',features:feats}));
    const r=new RecGov(file);
    assert.equal(r.within([-120,37,-119,38]).points.filter(p=>p.kind==='permit-entrance').length,0,'all kinds: the dense kind fills the limit');
    const only=r.within([-120,37,-119,38],'permit-entrance');
    assert.deepEqual(only.points.map(p=>p.name),['Entry']);assert.equal(only.truncated,false);
    assert.equal(r.within([-120,37,-119,38],'permit-entrance,nonsense').points.length,1);
    assert.equal(r.within([-120,37,-119,38],'nonsense').points.length,0);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('Recreation.gov: missing, blank or out-of-range map areas are refused, not read as 0',()=>{
  const r=new RecGov('/nonexistent/trails.geojson');
  for(const b of [[null,null,'1','1'],['','-1','1','1'],['-1','-1',null,'1'],['179','93','180','94'],[-181,10,-180,11],[' ','1','2','3']])
    assert.throws(()=>r.within(b),/Invalid/,JSON.stringify(b));
  assert.equal(r.within(['-120','37','-119','38']).available,false);
});

test('Recreation.gov: one malformed record is skipped, a damaged file keeps the last good copy and is not reread each request',()=>{
  const dir=mkdtempSync(join(tmpdir(),'recgov-')),file=join(dir,'trails.geojson');
  try{
    writeFileSync(file,JSON.stringify({type:'FeatureCollection',features:[
      {type:'Feature',geometry:{type:'Point',coordinates:null},properties:{kind:'facility',id:'x'}},
      {type:'Feature',geometry:{type:'Point',coordinates:[-119.5]},properties:{kind:'facility',id:'y'}},
      null,
      feature(-119.5,37.7,{kind:'facility',id:'1',name:{bad:1},activities:'HIKING',description:42,permit:['x']}),
      feature(-119.6,37.7,{kind:'unknown',id:'2',name:'Odd'})]}));
    const r=new RecGov(file),got=r.within([-120,37,-119,38]);
    assert.equal(got.available,true);assert.equal(got.points.length,1);
    assert.deepEqual([got.points[0].name,got.points[0].activities,got.points[0].description,got.points[0].permit],['',[],'','']);
    writeFileSync(file,'{"type":"FeatureCollection","features":[');utimesSync(file,new Date(),new Date(Date.now()+5000));
    const err=console.error;let logged=0;console.error=()=>{logged++;};
    try{const again=r.within([-120,37,-119,38]);assert.equal(again.available,true);assert.equal(again.points.length,1);
      r.within([-120,37,-119,38]);assert.equal(logged,1,'damaged file read once, not per request');}
    finally{console.error=err;}
  }finally{rmSync(dir,{recursive:true,force:true});}
});
