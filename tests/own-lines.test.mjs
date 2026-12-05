import {test} from 'node:test';
import assert from 'node:assert/strict';
import {canonical,unswap,swapIn,editTarget,stillTarget,ownCopyLines,routePath,calculate} from '../public/route-edit.js';
import {heldStretch,heldAnchors} from '../public/route-merge.js';

// The planner swaps your own line into the route while you draw it (route-edit.js). These are the rules that keep it
// from ever leaking into the route itself.
const P=(a,b)=>({lat:a,lng:b});
const route=()=>({id:'r',name:'Route',points:[P(37,-119),P(37.01,-119)],routing:{anchors:[P(37,-119),P(37.01,-119)],legs:[{mode:'snap',points:[P(37,-119),P(37.01,-119)]}]},
  lines:[{id:'mine',by:'me',routing:{anchors:[P(38,-119),P(38.01,-119)],legs:[{mode:'snap',points:[P(38,-119),P(38.01,-119)]}]}},{id:'theirs',by:'them',routing:{anchors:[P(39,-119)],legs:[]}}]});

test('a calculation started on your own line is not applied once you have left it',()=>{
  const d=route();swapIn(d,'mine');
  const t=editTarget(d);assert.equal(stillTarget(t,d),true);
  // Leaving Plan while it is calculated puts the route back.
  unswap(d);assert.equal(stillTarget(t,d),false,'the result would otherwise replace the route with your line');
  assert.equal(d.routing.anchors[0].lat,37);
  // Going back to the same line is a new edit too: the old answer is for a version of it that is gone.
  swapIn(d,'mine');assert.equal(stillTarget(t,d),false);
  // And on the route itself, an edit started there stays applicable.
  unswap(d);const onRoute=editTarget(d);assert.equal(stillTarget(onRoute,d),true);
});

test('Keep copy keeps your own unfinished line, never other people’s',()=>{
  const d=route();swapIn(d,'mine');d.routing.anchors.push(P(38.02,-119));d.routing.legs.push({mode:'point',points:[P(38.01,-119),P(38.02,-119)]});
  unswap(d);const kept=ownCopyLines(d,'me');
  assert.deepEqual(kept.map(l=>l.id),['mine']);assert.equal(kept[0].routing.anchors.length,3,'the drawing in progress is in the copy');
});

test('the stored route while on your own line: the route, its way back, and your line in the lines',()=>{
  const d={...route(),outAndBack:true};d.points=routePath(d.routing,true);swapIn(d,'mine');
  assert.equal(d.outAndBack,undefined);
  const c=canonical(d);assert.equal(c.outAndBack,true);assert.equal(c.points.length,3);assert.equal(c.lines.find(l=>l.id==='mine').routing.anchors[0].lat,38);
});

// A shared line: their stretch (and, out and back, the same stretch again turned round), then mine.
const X=[P(37,-119),P(37.005,-119.001),P(37.01,-119)],back=l=>({...l,points:[...l.points].reverse()});
const theirs=()=>({mode:'snap',points:structuredClone(X),by:'them'}),own=(a,b)=>({mode:'snap',points:[a,b],by:'me'});

test('a shared line: a change may not take away a stretch someone else drew, and the same stretch twice counts twice',()=>{
  const end=P(37.02,-119),line={anchors:[X[0],X[2],X[0],end],legs:[theirs(),back(theirs()),own(X[0],end)]};
  assert.equal(heldStretch(line,line,'me'),null);
  // Mine is mine to remove; theirs is not, whichever way it runs.
  assert.equal(heldStretch(line,{anchors:line.anchors.slice(0,3),legs:line.legs.slice(0,2)},'me'),null);
  assert.equal(heldStretch(line,{anchors:[],legs:[]},'me'),'them');
  assert.equal(heldStretch(line,{anchors:[X[2],X[0],end],legs:[line.legs[1],line.legs[2]]},'me'),'them','one of the two is gone');
  assert.equal(heldStretch(line,{anchors:[end,X[0],X[2],X[0]],legs:[back(line.legs[2]),theirs(),back(theirs())]},'me'),null,'turned round, both still there');
  // Any change to it is taking it away: a moved end, a trail name.
  const moved=structuredClone(line);moved.legs[0].points[2]=P(37.0101,-119);assert.equal(heldStretch(line,moved,'me'),'them');
  // Its drawer may change it.
  assert.equal(heldStretch(line,{anchors:[],legs:[]},'them'),'me');
});

test('a shared line: drawing on from someone’s stretch never moves its end, however close to the trail the snap lands',async()=>{
  const line={anchors:[X[0],X[2]],legs:[theirs()]},to=P(37.02,-119);
  // The trail service answers from the nearest point on the trail: a hair off their end, well within the tap tolerance.
  const snap=async(a,b)=>({points:[{lat:a.lat+1e-13,lng:a.lng},{lat:(a.lat+b.lat)/2,lng:a.lng+1e-4},b]});
  const add=()=>{const c=structuredClone(line);c.anchors.push(to);c.legs.push({mode:'snap',points:[c.anchors.at(-2),to]});return c;};
  // Unpinned, their end is pulled onto the snap's first point: their stretch is no longer what they drew.
  assert.equal(heldStretch(line,await calculate(add(),[1],snap),'me'),'them');
  const c=add(),held=heldAnchors(c,'me');assert.deepEqual([...held],[0,1]);
  await calculate(c,[1],snap,null,{pinned:held});
  assert.equal(heldStretch(line,c,'me'),null);assert.deepEqual(c.anchors[1],X[2]);assert.deepEqual(c.legs[1].points[0],X[2]);assert.equal(c.legs[1].points.length,3);
  // Your own stretches hold nothing.
  assert.equal(heldAnchors(c,'them').size,0);
});
