import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseInterchange} from '../public/interchange.js';

test('GPX imports reject absent and blank coordinates and keep genuine zero coordinates',t=>{
  const attrs={lat:'0',lon:'0'},point={getAttribute:key=>attrs[key]??null,getElementsByTagNameNS:()=>[]};
  globalThis.DOMParser=class{parseFromString(){return {querySelector:()=>null,getElementsByTagNameNS:(_,tag)=>tag==='wpt'?[point]:[]};}};
  t.after(()=>delete globalThis.DOMParser);
  const read=()=>parseInterchange('','pins.gpx').features[0].geometry.coordinates;
  assert.deepEqual(read(),[0,0]);
  for(const [key,value] of [['lat',null],['lon','  '],['lat','91'],['lon','bad']]){
    attrs[key]=value;assert.throws(read,/coordinate/i);attrs[key]='0';
  }
});
