import test from 'node:test';
import assert from 'node:assert/strict';
import {poiAt,poiFeature,poiIcon} from '../public/poi.js';
import {bookmarkIcons} from '../public/bookmark-icons.js';

test('basemap points of interest become named bookmarks with a matching icon',()=>{
  const peak={properties:{name:' Mount Whitney ',kind:'peak'},geometry:{type:'Point',coordinates:[-118.29,36.58]}};
  assert.deepEqual(poiFeature(peak),{name:'Mount Whitney',kind:'peak',icon:'summit',lat:36.58,lng:-118.29});
  assert.equal(poiFeature({properties:{kind:'peak'},geometry:peak.geometry}),null);
  assert.equal(poiFeature({properties:{name:'Ridge'},geometry:{type:'LineString',coordinates:[[0,0],[1,1]]}}),null);
  assert.equal(poiIcon('unknown'),'flag');
  for(const kind of ['peak','camp_site','spring','waterfall','parking','viewpoint','toilets','picnic_site','shelter','cave_entrance'])
    assert.ok(Object.hasOwn(bookmarkIcons,poiIcon(kind)),kind);
});

test('a tap finds the first named feature on POI symbol layers only',()=>{
  let asked;
  const ml={getStyle:()=>({layers:[{id:'roads',type:'line','source-layer':'roads'},{id:'pois',type:'symbol','source-layer':'pois'}]}),
    queryRenderedFeatures:(box,o)=>{asked={box,o};return [{properties:{kind:'peak'},geometry:{type:'Point',coordinates:[1,2]}},
      {properties:{name:'Lewis Peak',kind:'peak'},geometry:{type:'Point',coordinates:[3,4]}}];}};
  assert.equal(poiAt(ml,50,60).name,'Lewis Peak');
  assert.deepEqual(asked.o.layers,['pois']);
  assert.deepEqual(asked.box,[[38,48],[62,72]]);
  assert.equal(poiAt({getStyle:()=>({layers:[]})},0,0),null);
});

test('basemap elevation preserves metre values, including zero, and skips missing values',()=>{
  const feature=props=>poiFeature({properties:{name:'Pass',...props},geometry:{type:'Point',coordinates:[0,0]}});
  assert.equal(feature({elevation:0}).elevation,0);
  assert.equal(feature({elevation:'',ele:'1440.5'}).elevation,1440.5);
  assert.equal(feature({ele:'1000 ft'}).elevation,304.8);
  assert.equal(feature({ele:'unknown'}).elevation,undefined);
});

test('parking is tappable from the disk, P and name in both map styles, even for an unnamed lot',()=>{
  for(const prefix of ['bm-','']){
    const layer=(id,type,layout)=>({id:prefix+id,type,source:'rctrails','source-layer':'trails',layout});
    const layers=[layer('rc-trails','line'),layer('rc-trail-labels','symbol',{'symbol-placement':'line'}),
      layer('rc-parking','circle'),layer('rc-parking-p','symbol'),layer('rc-parking-name','symbol')];
    const ml={getStyle:()=>({layers}),queryRenderedFeatures:(_,opts)=>{
      assert.deepEqual(opts.layers,layers.slice(2).map(l=>l.id));
      return [{source:'rctrails',properties:{kind:'parking'},geometry:{type:'Point',coordinates:[-123,40]}}];
    }};
    assert.deepEqual(poiAt(ml,20,30),{name:'Parking',icon:'parking',kind:'parking',lat:40,lng:-123});
  }
});
