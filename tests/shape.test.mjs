import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeShape,retraceShare,composeName,suggestName} from '../public/route-edit.js';

// Metres north/east of a point near San Diego, as lat/lng.
const P=(n,e)=>({lat:32.7+n/110540,lng:-117.2+e/(111320*Math.cos(32.7*Math.PI/180))});
const line=(...pts)=>{const out=[];for(let i=1;i<pts.length;i++){const [a,b]=[pts[i-1],pts[i]],n=20;for(let k=0;k<n;k++)out.push(P(a[0]+(b[0]-a[0])*k/n,a[1]+(b[1]-a[1])*k/n));}out.push(P(...pts.at(-1)));return out;};

test('a square walked round is a loop',()=>assert.equal(routeShape(line([0,0],[800,0],[800,800],[0,800],[0,0])),'loop'));
test('there and back along the same path is an out & back, not a loop',()=>{const r=line([0,0],[900,0],[900,600],[900,0],[0,0]);assert.ok(retraceShare(r)>.9);assert.equal(routeShape(r),'outAndBack');});
test('a large loop with a short out-and-back stem still counts as a loop',()=>{const r=line([0,0],[200,0],[200,700],[900,700],[900,0],[200,0],[0,0]);assert.ok(retraceShare(r)<.3,String(retraceShare(r)));assert.equal(routeShape(r),'loop');});
test('ending away from the start is one way',()=>assert.equal(routeShape(line([0,0],[2000,0])),'oneWay'));
test('names follow the shape',()=>{
  const trails=[{name:'Bay Trail',m:3000}];
  assert.equal(composeName({trails,outAndBack:true}),'Bay Trail Out & Back');
  assert.equal(suggestName({points:line([0,0],[900,0],[0,0]),routing:{legs:[{trails}]}}),'Bay Trail Out & Back');
  assert.equal(suggestName({points:line([0,0],[800,0],[800,800],[0,800],[0,0]),routing:{legs:[{trails}]}}),'Bay Trail Loop');
});
import {validateDocument} from '../lib/geo.mjs';
test('a route can be stored as a draft (auto-saved), and the mark is dropped when saved normally',()=>{
  const base={name:'X',points:[{lat:1,lng:1},{lat:1.001,lng:1}],checkpoints:[]};
  assert.equal(validateDocument({...base,draft:true}).draft,true);
  assert.equal(validateDocument(base).draft,undefined);
  assert.equal(validateDocument({...base,draft:'yes'}).draft,undefined);
});
