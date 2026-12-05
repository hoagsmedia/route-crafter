import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';

// Co-editing a route: a real server in Tailscale mode on a Unix socket, with invited people.
const dir=mkdtempSync(join(tmpdir(),'rc-collab-')),socket=join(dir,'http.sock');let child;
const OWNER='owner@example.com',EDITOR='editor@example.com',VIEWER='viewer@example.com',OTHER='other@example.com';
async function start(logins){
  child=spawn(process.execPath,['server.mjs'],{cwd:join(import.meta.dirname,'..'),env:{...process.env,AUTH_MODE:'tailscale',SOCKET_PATH:socket,DATA_DIR:dir,OWNER_LOGIN:logins[0],TAILSCALE_ALLOWED_LOGINS:logins.join(','),OSM_FIXTURE:join(import.meta.dirname,'fixtures/network.json')},stdio:['ignore','pipe','pipe']});
  let ready='';await new Promise((resolve,reject)=>{child.stdout.on('data',d=>{ready+=d;if(ready.includes('Unix socket'))resolve();});child.on('exit',c=>reject(Error('Server exited '+c)));});
}
async function stop(){if(child&&child.exitCode===null){child.kill();await once(child,'exit');}}
before(()=>start([OWNER,EDITOR,VIEWER,OTHER]));
after(async()=>{await stop();rmSync(dir,{recursive:true,force:true});});
function call(path,login,{method='GET',body,headers={}}={}){return new Promise((resolve,reject)=>{const req=http.request({socketPath:socket,path,method,headers:{...(login?{'Tailscale-User-Login':login}:{}),...(body?{'Content-Type':'application/json'}:{}),...headers}},res=>{let t='';res.on('data',d=>t+=d);res.on('end',()=>resolve({status:res.statusCode,body:t?JSON.parse(t):null}));});req.on('error',reject);if(body)req.write(JSON.stringify(body));req.end();});}

// A snapped route: two legs that follow a trail (many points), with the anchors that made them.
const line=(a,b,n)=>Array.from({length:n},(_,i)=>({lat:a.lat+(b.lat-a.lat)*i/(n-1)+(i%2?1e-5:0),lng:a.lng+(b.lng-a.lng)*i/(n-1)}));
function snapped(name,anchors){
  const legs=anchors.slice(1).map((b,i)=>({mode:'snap',points:line(anchors[i],b,12)}));
  return {name,folder:'Trips',points:legs.flatMap((l,i)=>i?l.points.slice(1):l.points),checkpoints:[],routing:{anchors,legs}};
}
const A={lat:37.74,lng:-119.57},B={lat:37.75,lng:-119.58},C={lat:37.76,lng:-119.585},D={lat:37.77,lng:-119.59};
// What the editor sends that must survive exactly: name, snapped points, anchors/legs, checkpoints.
// (Who drew each leg, `by`, is the server's to add; compared separately below.)
const strip=({name,points,routing,checkpoints})=>({name,points,checkpoints,routing:routing&&{anchors:routing.anchors,legs:routing.legs.map(({by:_,...l})=>l)}});
let grantId;

test('an owner invites a member to edit one route; snapped geometry and anchors/legs round-trip exactly',async()=>{
  assert.equal((await call('/api/routes/ridge',OWNER,{method:'PUT',body:snapped('Ridge',[A,B,C])})).status,200);
  const viewOnly=await call('/api/grants',OWNER,{method:'POST',body:{grantee:VIEWER,scope:{kind:'routes',id:'ridge'}}});
  assert.equal(viewOnly.body.level,'view');
  const g=await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'ridge'},level:'edit'}});
  assert.equal(g.status,200);assert.equal(g.body.level,'edit');grantId=g.body.id;
  const listed=(await call('/api/shared-with-me',EDITOR)).body.find(d=>d.id==='ridge');
  assert.equal(listed.canEdit,true);assert.equal(listed.grantId,grantId);
  assert.equal((await call('/api/shared-with-me',VIEWER)).body.find(d=>d.id==='ridge').canEdit,undefined,'a view grant is not editable');
  const opened=(await call('/api/collab/'+grantId,EDITOR)).body;
  assert.equal(opened.sharedBy,OWNER);assert.equal(opened.canEdit,true);
  // The editor extends the route by a snapped leg.
  const edited=snapped('Ridge and lake',[A,B,C,D]);
  edited.startTime='2026-11-01T08:30:00.000Z';
  edited.checkpoints.push({...C,name:'Summit',targetTime:'2026-11-01T12:30:00.000Z'});
  const saved=await call('/api/collab/'+grantId,EDITOR,{method:'PUT',body:{...edited,baseUpdatedAt:opened.updatedAt}});
  assert.equal(saved.status,200);assert.equal(saved.body.editedBy,EDITOR);
  const own=(await call('/api/routes/ridge',OWNER)).body;
  assert.equal(own.startTime,edited.startTime);
  assert.deepEqual(strip(own),strip(edited),'points AND routing anchors/legs are stored exactly as sent');
  assert.equal(own.routing.legs.length,3);assert.ok(own.points.length>20,'never a straight line');
  assert.equal(own.editedBy,EDITOR);assert.equal(own.folder,'Trips');
  assert.notEqual(own.updatedAt,opened.updatedAt);
});

test('concurrent saves never overwrite each other: the stale one gets 409 with the current version',async()=>{
  const base=(await call('/api/collab/'+grantId,EDITOR)).body.updatedAt;
  // The owner saves first, from the same version.
  const ownerEdit=snapped('Owner version',[A,C,D]);
  assert.equal((await call('/api/routes/ridge',OWNER,{method:'PUT',body:{...ownerEdit,baseUpdatedAt:base}})).status,200);
  const mine=snapped('Editor version',[A,B,D]);
  const stale=await call('/api/collab/'+grantId,EDITOR,{method:'PUT',body:{...mine,baseUpdatedAt:base}});
  assert.equal(stale.status,409);assert.equal(stale.body.conflict,true);
  assert.equal(stale.body.current.name,'Owner version');assert.deepEqual(stale.body.current.routing,(await call('/api/routes/ridge',OWNER)).body.routing);
  assert.equal((await call('/api/routes/ridge',OWNER)).body.name,'Owner version','the owner’s save is kept');
  // "Replace": the editor re-saves on the version they were shown; their full routing wins intact.
  const replaced=await call('/api/collab/'+grantId,EDITOR,{method:'PUT',body:{...mine,baseUpdatedAt:stale.body.current.updatedAt}});
  assert.equal(replaced.status,200);
  assert.deepEqual(strip((await call('/api/routes/ridge',OWNER)).body),strip(mine));
  // The owner's own stale save is refused the same way.
  const ownerStale=await call('/api/routes/ridge',OWNER,{method:'PUT',body:{...ownerEdit,baseUpdatedAt:base}});
  assert.equal(ownerStale.status,409);assert.equal(ownerStale.body.current.editedBy,EDITOR);
  // A collaborator save must say which version it is based on.
  assert.equal((await call('/api/collab/'+grantId,EDITOR,{method:'PUT',body:mine})).status,400);
});

test('re-saving an unchanged route is not a new version',async()=>{
  const cur=(await call('/api/collab/'+grantId,EDITOR)).body,again=await call('/api/collab/'+grantId,EDITOR,{method:'PUT',body:{...cur,baseUpdatedAt:cur.updatedAt}});
  assert.equal(again.status,200);assert.equal(again.body.updatedAt,cur.updatedAt);
  const own=(await call('/api/routes/ridge',OWNER)).body,mine=await call('/api/routes/ridge',OWNER,{method:'PUT',body:{...own,baseUpdatedAt:own.updatedAt}});
  assert.equal(mine.body.updatedAt,own.updatedAt);assert.equal(mine.body.editedBy,own.editedBy);
});

test('an editor cannot move, delete, or re-share the route, or use a draft flag',async()=>{
  const cur=(await call('/api/collab/'+grantId,EDITOR)).body;
  const moved=await call('/api/collab/'+grantId,EDITOR,{method:'PUT',body:{...cur,name:'Moved?',folder:'Elsewhere',draft:true,baseUpdatedAt:cur.updatedAt}});
  assert.equal(moved.status,200);const own=(await call('/api/routes/ridge',OWNER)).body;
  assert.equal(own.folder,'Trips','the owner keeps the folder');assert.equal(own.draft,undefined);assert.equal(own.name,'Moved?');
  assert.equal((await call('/api/collab/'+grantId,EDITOR,{method:'DELETE'})).status,405);
  assert.equal((await call('/api/collab/'+grantId,EDITOR,{method:'POST',body:{}})).status,405);
  assert.equal((await call('/api/grants',EDITOR,{method:'POST',body:{grantee:OTHER,scope:{kind:'routes',id:'ridge'}}})).status,400,'cannot share someone else’s route');
  assert.equal((await call('/api/grants',EDITOR,{method:'POST',body:{grantee:OTHER,scope:{kind:'routes',id:'ridge'},level:'edit'}})).status,400);
  assert.equal((await call('/api/routes/ridge',EDITOR)).status,404,'the normal library path never reaches the owner’s route');
  assert.equal((await call('/api/routes/ridge',EDITOR,{method:'DELETE'})).status,200);
  assert.equal((await call('/api/routes/ridge',OWNER)).status,200,'a delete in the editor’s own library does not touch the owner’s route');
});

test('edit grants are single routes only',async()=>{
  await call('/api/activities/hike',OWNER,{method:'PUT',body:{name:'Hike',folder:'Trips',points:[A,B],checkpoints:[],startedAt:'2026-11-13T10:00:00Z',endedAt:'2026-11-13T11:00:00Z',source:'ios'}});
  assert.equal((await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{folder:'Trips'},level:'edit'}})).status,400);
  assert.equal((await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'activities',id:'hike'},level:'edit'}})).status,400);
  assert.equal((await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'ridge'},level:'admin'}})).status,400);
  // A view-only folder grant on the same route does not hide the edit grant.
  assert.equal((await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{folder:'Trips'}}})).status,200);
  const items=(await call('/api/shared-with-me',EDITOR)).body.filter(d=>d.id==='ridge');
  assert.equal(items.length,1);assert.equal(items[0].canEdit,true);assert.equal(items[0].grantId,grantId);
});

test('each leg records who drew it: decided by the server, kept while unchanged, never taken from the client',async()=>{
  await call('/api/routes/colors',OWNER,{method:'PUT',body:snapped('Colors',[A,B,C])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'colors'},level:'edit'}})).body;
  let cur=(await call('/api/collab/'+g.id,EDITOR)).body;assert.deepEqual(cur.routing.legs.map(l=>l.by),[OWNER,OWNER]);
  // The editor adds a leg and claims the owner's legs as theirs: only the new leg is theirs.
  const next=snapped('Colors',[A,B,C,D]);next.routing.legs=next.routing.legs.map(l=>({...l,by:EDITOR}));next.routing.legs[0].by=OTHER;
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...next,baseUpdatedAt:cur.updatedAt}})).body;
  assert.deepEqual(cur.routing.legs.map(l=>l.by),[OWNER,OWNER,EDITOR]);
  // The owner re-saves it unchanged: still a no-op, authors kept.
  const own=(await call('/api/routes/colors',OWNER)).body,again=(await call('/api/routes/colors',OWNER,{method:'PUT',body:{...own,baseUpdatedAt:own.updatedAt}})).body;
  assert.equal(again.updatedAt,own.updatedAt);assert.deepEqual(again.routing.legs.map(l=>l.by),[OWNER,OWNER,EDITOR]);
});

test('own lines: each person changes only their own; the owner may remove any; joined legs keep their author',async()=>{
  await call('/api/routes/plans',OWNER,{method:'PUT',body:snapped('Plans',[A,B])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'plans'},level:'edit'}})).body;
  const line=(id,anchors,by)=>({id,by,routing:snapped('x',anchors).routing});
  let cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  // The editor starts a line, claiming it is the owner's: it is recorded as theirs.
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[line('ed1',[C,D],OWNER)],baseUpdatedAt:cur.updatedAt}})).body;
  assert.equal(cur.lines[0].by,EDITOR);assert.deepEqual(cur.lines[0].routing.legs.map(l=>l.by),[EDITOR]);
  // The owner adds their own line; changing the editor's is refused, removing it is not.
  let own=(await call('/api/routes/plans',OWNER)).body;
  own=(await call('/api/routes/plans',OWNER,{method:'PUT',body:{...own,lines:[...own.lines,line('own1',[A,D])],baseUpdatedAt:own.updatedAt}})).body;
  assert.deepEqual(own.lines.map(l=>[l.id,l.by]),[['ed1',EDITOR],['own1',OWNER]]);
  const bent={...own,lines:[line('ed1',[C,B]),own.lines[1]],baseUpdatedAt:own.updatedAt};
  assert.equal((await call('/api/routes/plans',OWNER,{method:'PUT',body:bent})).status,403);
  // The editor cannot change or remove the owner's line.
  cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[cur.lines[0]],baseUpdatedAt:cur.updatedAt}})).status,403);
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[cur.lines[0],line('own1',[A,C])],baseUpdatedAt:cur.updatedAt}})).status,403);
  // A save from an older version that still has older lines is a conflict to merge, not a refusal.
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[cur.lines[0]],baseUpdatedAt:'2026-01-01T00:00:00.000Z'}})).status,409);
  // The editor joins their line onto the route: those legs stay theirs in the route.
  const joined=snapped('Plans',[A,B,C,D]);joined.routing.legs[2]=cur.lines[0].routing.legs[0];
  joined.points=joined.routing.legs.flatMap((l,i)=>i?l.points.slice(1):l.points);
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,...joined,lines:[cur.lines[1]],baseUpdatedAt:cur.updatedAt}})).body;
  assert.equal(cur.routing.legs[2].by,EDITOR);assert.equal(cur.routing.legs[0].by,OWNER);assert.deepEqual(cur.lines.map(l=>l.id),['own1']);
  // The owner removes their own line.
  own=(await call('/api/routes/plans',OWNER)).body;
  own=(await call('/api/routes/plans',OWNER,{method:'PUT',body:{...own,lines:[],baseUpdatedAt:own.updatedAt}})).body;assert.equal(own.lines,undefined);
});

test('shared lines: lines joined into one keep each stretch its drawer’s; only they change it; it joins the route the same',async()=>{
  await call('/api/routes/shared-line',OWNER,{method:'PUT',body:snapped('Shared line',[A,B])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'shared-line'},level:'edit'}})).body;
  const leg=(a,b)=>snapped('x',[a,b]).routing.legs[0];
  // The owner draws C→D; the editor draws D→A (two lines).
  let own=(await call('/api/routes/shared-line',OWNER)).body;
  own=(await call('/api/routes/shared-line',OWNER,{method:'PUT',body:{...own,lines:[{id:'ownL',routing:{anchors:[C,D],legs:[leg(C,D)]}}],baseUpdatedAt:own.updatedAt}})).body;
  let cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  // The editor attaches their stretch to the end of the owner's line: one line, C→D (owner's) then D→A (theirs).
  const joined={id:'ownL',routing:{anchors:[C,D,A],legs:[cur.lines[0].routing.legs[0],leg(D,A)]}};
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[joined],baseUpdatedAt:cur.updatedAt}})).body;
  assert.equal(cur.lines.length,1);assert.equal(cur.lines[0].by,OWNER,'still the line its starter began');
  assert.deepEqual(cur.lines[0].routing.legs.map(l=>l.by),[OWNER,EDITOR]);
  // The editor can carry on from its end, but not bend or take away the owner's stretch.
  const more={...joined,routing:{anchors:[C,D,A,C],legs:[...joined.routing.legs,leg(A,C)]}};
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[more],baseUpdatedAt:cur.updatedAt}})).body;
  assert.deepEqual(cur.lines[0].routing.legs.map(l=>l.by),[OWNER,EDITOR,EDITOR]);
  const bent={...more,routing:{anchors:[B,D,A,C],legs:[leg(B,D),...more.routing.legs.slice(1)]}};
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[bent],baseUpdatedAt:cur.updatedAt}})).status,403);
  const renamed=structuredClone(cur.lines[0]);renamed.routing.legs[0].trails=[{name:'Not their trail',m:100}];
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[renamed],baseUpdatedAt:cur.updatedAt}})).status,403);
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[],baseUpdatedAt:cur.updatedAt}})).status,403,'nor remove the line holding it');
  // Joined into the route (the line leaves): each stretch stays its drawer's there.
  const route={...snapped('Shared line',[A,B]),routing:{anchors:[A,B,C,D,A,C],legs:[cur.routing.legs[0],leg(B,C),...cur.lines[0].routing.legs]}};
  route.points=route.routing.legs.flatMap((l,i)=>i?l.points.slice(1):l.points);
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,...route,lines:[],baseUpdatedAt:cur.updatedAt}})).body;
  assert.equal(cur.lines,undefined);assert.deepEqual(cur.routing.legs.slice(2).map(l=>l.by),[OWNER,EDITOR,EDITOR]);
});

test('shared lines: no taking someone’s line by moving it into the route, to a new id, or by a made-up copy; turned round is the same stretch',async()=>{
  await call('/api/routes/hold',OWNER,{method:'PUT',body:snapped('Hold',[A,B])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'hold'},level:'edit'}})).body;
  const leg=(a,b)=>snapped('x',[a,b]).routing.legs[0];
  let own=(await call('/api/routes/hold',OWNER)).body;
  own=(await call('/api/routes/hold',OWNER,{method:'PUT',body:{...own,lines:[{id:'ownL',routing:{anchors:[C,D],legs:[leg(C,D)]}}],baseUpdatedAt:own.updatedAt}})).body;
  let cur=(await call('/api/collab/'+g.id,EDITOR)).body;const theirs=cur.lines[0];
  // Into the route (the line gone) by someone who drew none of it: refused.
  const route={anchors:[...cur.routing.anchors,C,D],legs:[...cur.routing.legs,leg(B,C),theirs.routing.legs[0]]};
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,routing:route,points:route.legs.flatMap((l,i)=>i?l.points.slice(1):l.points),lines:[],baseUpdatedAt:cur.updatedAt}})).status,403);
  // To a new id: refused.
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[{...theirs,id:'mine'}],baseUpdatedAt:cur.updatedAt}})).status,403);
  // A copy with a made-up trail name is the editor's, not credited to the owner (so the editor may delete it again).
  const fake={...structuredClone(theirs.routing.legs[0]),trails:[{name:'Owner says hi',m:100}]};
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[theirs,{id:'copy',routing:{anchors:[C,D],legs:[fake]}}],baseUpdatedAt:cur.updatedAt}})).body;
  assert.deepEqual(cur.lines.map(l=>[l.id,l.by,l.routing.legs[0].by]),[['ownL',OWNER,OWNER],['copy',EDITOR,EDITOR]]);
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[cur.lines[0]],baseUpdatedAt:cur.updatedAt}})).body;
  // Attach onto it and turn the shared line round: the owner's stretch, reversed, is still the owner's.
  const shared={id:'ownL',routing:{anchors:[C,D,A],legs:[cur.lines[0].routing.legs[0],leg(D,A)]}};
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[shared],baseUpdatedAt:cur.updatedAt}})).body;
  const flip=l=>({...l,points:[...l.points].reverse()});
  const turned={id:'ownL',routing:{anchors:[A,D,C],legs:cur.lines[0].routing.legs.slice().reverse().map(({by:_,...l})=>flip(l))}};
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[turned],baseUpdatedAt:cur.updatedAt}})).body;
  assert.deepEqual(cur.lines[0].routing.legs.map(l=>l.by),[EDITOR,OWNER]);
  // Joined into the route turned round, by someone who drew some of it: each stretch stays its drawer's there.
  const r2={anchors:[...cur.routing.anchors,...turned.routing.anchors],legs:[...cur.routing.legs,leg(B,A),...cur.lines[0].routing.legs]};
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,routing:r2,points:r2.legs.flatMap((l,i)=>i?l.points.slice(1):l.points),lines:[],baseUpdatedAt:cur.updatedAt}})).body;
  assert.deepEqual(cur.routing.legs.slice(-2).map(l=>l.by),[EDITOR,OWNER]);
});

test('shared lines: a copy of a route stretch is the copier’s; a route turned round keeps who drew each stretch',async()=>{
  await call('/api/routes/turn',OWNER,{method:'PUT',body:snapped('Turn',[A,B,C])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'turn'},level:'edit'}})).body;
  let cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  // A new line copying the owner's route stretch: the editor's line and stretch (so the editor may remove it again).
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[{id:'cp',routing:{anchors:[A,B],legs:[cur.routing.legs[0]]}}],baseUpdatedAt:cur.updatedAt}})).body;
  assert.deepEqual([cur.lines[0].by,cur.lines[0].routing.legs[0].by],[EDITOR,EDITOR]);
  // The owner reverses the route: each stretch keeps its drawer.
  let own=(await call('/api/routes/turn',OWNER)).body;assert.deepEqual(own.routing.legs.map(l=>l.by),[OWNER,OWNER]);
  const back={anchors:[...own.routing.anchors].reverse(),legs:[...own.routing.legs].reverse().map(({by:_,...l})=>({...l,points:[...l.points].reverse()}))};
  cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,routing:back,points:back.legs.flatMap((l,i)=>i?l.points.slice(1):l.points),baseUpdatedAt:cur.updatedAt}})).body;
  assert.deepEqual(cur.routing.legs.map(l=>l.by),[OWNER,OWNER]);
});

test('joined stretches stay their drawer’s in the route: extend, join, then delete is refused; the route’s own stretches stay editable',async()=>{
  await call('/api/routes/joined',OWNER,{method:'PUT',body:snapped('Joined',[A,B])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'joined'},level:'edit'}})).body;
  const leg=(a,b)=>snapped('x',[a,b]).routing.legs[0],pts=r=>r.legs.flatMap((l,i)=>i?l.points.slice(1):l.points);
  let own=(await call('/api/routes/joined',OWNER)).body;
  own=(await call('/api/routes/joined',OWNER,{method:'PUT',body:{...own,lines:[{id:'L',routing:{anchors:[C,D],legs:[leg(C,D)]}}],baseUpdatedAt:own.updatedAt}})).body;
  let cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  // The editor extends the owner's line, then joins it into the route (allowed: they drew some of it).
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[{id:'L',routing:{anchors:[C,D,A],legs:[cur.lines[0].routing.legs[0],leg(D,A)]}}],baseUpdatedAt:cur.updatedAt}})).body;
  const line=cur.lines[0].routing,route={anchors:[A,B,C,D,A],legs:[cur.routing.legs[0],leg(B,C),...line.legs]};
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,routing:route,points:pts(route),lines:[],baseUpdatedAt:cur.updatedAt}})).body;
  assert.deepEqual(cur.routing.legs.map(l=>[l.by,!!l.joined]),[[OWNER,false],[EDITOR,false],[OWNER,true],[EDITOR,true]]);
  // Deleting the owner's joined stretch from the route: refused. Their own joined stretch, and the route's own: fine.
  const without=(keep)=>{const r={anchors:[A,B,C].slice(0,keep.length+1),legs:keep};return {...cur,routing:r,points:pts(r),baseUpdatedAt:cur.updatedAt};};
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:without([cur.routing.legs[0],cur.routing.legs[1]])})).status,403);
  const trimmed={anchors:[B,C,D],legs:cur.routing.legs.slice(1,3)};
  const ok=await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,routing:trimmed,points:pts(trimmed),baseUpdatedAt:cur.updatedAt}});
  assert.equal(ok.status,200,JSON.stringify(ok.body));assert.deepEqual(ok.body.routing.legs.map(l=>[l.by,!!l.joined]),[[EDITOR,false],[OWNER,true]]);
  // The route's owner may take it away.
  own=(await call('/api/routes/joined',OWNER)).body;const r1={anchors:[B,C],legs:[own.routing.legs[0]]};
  assert.equal((await call('/api/routes/joined',OWNER,{method:'PUT',body:{...own,routing:r1,points:pts(r1),baseUpdatedAt:own.updatedAt}})).status,200);
});

test('joined stretches: no way round it through a line; only stretches really joined in are marked',async()=>{
  const leg=(a,b)=>snapped('x',[a,b]).routing.legs[0],pts=r=>r.legs.flatMap((l,i)=>i?l.points.slice(1):l.points);
  const setup=async id=>{await call('/api/routes/'+id,OWNER,{method:'PUT',body:snapped('J',[A,B])});
    const e=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id},level:'edit'}})).body;
    const o=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:OTHER,scope:{kind:'routes',id},level:'edit'}})).body;return [e.id,o.id];};
  const put=(g,who,cur,extra)=>call('/api/collab/'+g,who,{method:'PUT',body:{...cur,...extra,baseUpdatedAt:cur.updatedAt}});
  const route=r=>({routing:r,points:pts(r)});
  // OTHER draws B→C and joins it into the route. EDITOR moves it into a line, then deletes the line: refused.
  let [ge,go]=await setup('j1');let o=(await call('/api/collab/'+go,OTHER)).body;
  o=(await put(go,OTHER,o,{lines:[{id:'L',routing:{anchors:[B,C],legs:[leg(B,C)]}}]})).body;
  o=(await put(go,OTHER,o,{...route({anchors:[A,B,C],legs:[o.routing.legs[0],o.lines[0].routing.legs[0]]}),lines:[]})).body;
  assert.deepEqual(o.routing.legs.map(l=>[l.by,!!l.joined]),[[OWNER,false],[OTHER,true]]);
  let e=(await call('/api/collab/'+ge,EDITOR)).body;
  const moved=await put(ge,EDITOR,e,{...route({anchors:[A,B],legs:[e.routing.legs[0]]}),lines:[{id:'M',routing:{anchors:[B,C],legs:[e.routing.legs[1]]}}]});
  assert.equal(moved.status,200);assert.deepEqual(moved.body.lines[0].routing.legs.map(g=>g.by),[OTHER],'still OTHER’s, in the line');
  assert.equal((await put(ge,EDITOR,moved.body,{lines:[]})).status,403);
  // A copy of the route's own stretch in a line, the line then deleted: the route's stretch is not marked joined.
  [ge,go]=await setup('j2');e=(await call('/api/collab/'+ge,EDITOR)).body;
  e=(await put(ge,EDITOR,e,{lines:[{id:'M',routing:{anchors:[A,B],legs:[structuredClone(e.routing.legs[0])]}}]})).body;
  e=(await put(ge,EDITOR,e,{lines:[]})).body;assert.deepEqual(e.routing.legs.map(l=>[l.by,!!l.joined]),[[OWNER,false]]);
  o=(await call('/api/collab/'+go,OTHER)).body;assert.equal((await put(go,OTHER,o,route({anchors:[A,C],legs:[leg(A,C)]}))).status,200);
  // Nor can an editor protect their own route stretch that way.
  [ge,go]=await setup('j3');e=(await call('/api/collab/'+ge,EDITOR)).body;
  e=(await put(ge,EDITOR,e,route({anchors:[A,B,C],legs:[e.routing.legs[0],leg(B,C)]}))).body;
  e=(await put(ge,EDITOR,e,{lines:[{id:'M',routing:{anchors:[B,C],legs:[structuredClone(e.routing.legs[1])]}}]})).body;
  e=(await put(ge,EDITOR,e,{lines:[]})).body;assert.deepEqual(e.routing.legs.map(l=>!!l.joined),[false,false]);
  o=(await call('/api/collab/'+go,OTHER)).body;assert.equal((await put(go,OTHER,o,route({anchors:[A,B],legs:[o.routing.legs[0]]}))).status,200);
});

test('own lines: trail names on someone else’s line are theirs too; a copied line leg is not credited to its author',async()=>{
  await call('/api/routes/meta',OWNER,{method:'PUT',body:snapped('Meta',[A,B])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'meta'},level:'edit'}})).body;
  let own=(await call('/api/routes/meta',OWNER)).body;
  own=(await call('/api/routes/meta',OWNER,{method:'PUT',body:{...own,lines:[{id:'o1',routing:snapped('x',[C,D]).routing}],baseUpdatedAt:own.updatedAt}})).body;
  let cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  const renamed=structuredClone(cur.lines);renamed[0].routing.legs[0].trails=[{name:'Not their trail',m:10}];
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:renamed,baseUpdatedAt:cur.updatedAt}})).status,403);
  // Copying the owner's line leg into the route while the line stays: that leg is the editor's, not the owner's.
  const copied=snapped('Meta',[A,B,C,D]);copied.routing.legs[2]=cur.lines[0].routing.legs[0];copied.points=copied.routing.legs.flatMap((l,i)=>i?l.points.slice(1):l.points);
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,...copied,lines:cur.lines,baseUpdatedAt:cur.updatedAt}})).body;
  assert.equal(cur.routing.legs[2].by,EDITOR);
});

test('shared lines: a stretch someone drew twice (out and back) is counted twice; one copy never stands in for both',async()=>{
  await call('/api/routes/twice',OWNER,{method:'PUT',body:snapped('Twice',[A,B])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'twice'},level:'edit'}})).body;
  const leg=(a,b)=>snapped('x',[a,b]).routing.legs[0],back=l=>({...l,points:[...l.points].reverse()});
  // The owner's line goes C→D and back along the same trail; the editor draws on from its end.
  let own=(await call('/api/routes/twice',OWNER)).body;
  own=(await call('/api/routes/twice',OWNER,{method:'PUT',body:{...own,lines:[{id:'ob',routing:{anchors:[C,D,C],legs:[leg(C,D),back(leg(C,D))]}}],baseUpdatedAt:own.updatedAt}})).body;
  let cur=(await call('/api/collab/'+g.id,EDITOR)).body;const [out,home]=cur.lines[0].routing.legs,mine=leg(C,A);
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[{id:'ob',routing:{anchors:[C,D,C,A],legs:[out,home,mine]}}],baseUpdatedAt:cur.updatedAt}})).body;
  assert.deepEqual(cur.lines[0].routing.legs.map(l=>l.by),[OWNER,OWNER,EDITOR]);
  // Taking away the owner's way out (the way back is the same stretch, turned round): refused, in the line…
  const cut={id:'ob',routing:{anchors:[D,C,A],legs:[home,mine]}};
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[cut],baseUpdatedAt:cur.updatedAt}})).status,403);
  // …and when the line is joined into the route with only one of the two.
  const join=legs=>{const routing={anchors:[A,B,...legs.slice(1).map(l=>l.points[0]),legs.at(-1).points.at(-1)],legs:[cur.routing.legs[0],...legs]};return {...cur,routing,points:routing.legs.flatMap((l,i)=>i?l.points.slice(1):l.points),lines:[],baseUpdatedAt:cur.updatedAt};};
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:join([leg(B,D),home,mine])})).status,403);
  const whole=await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:join([leg(B,C),out,home,mine])});
  assert.equal(whole.status,200);assert.deepEqual(whole.body.routing.legs.slice(2).map(l=>l.by),[OWNER,OWNER,EDITOR]);
});

test('shared lines: your own copy of a stretch never stands in for someone’s, so who drew it cannot be swapped',async()=>{
  await call('/api/routes/swap',OWNER,{method:'PUT',body:snapped('Swap',[A,B])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'swap'},level:'edit'}})).body;
  const leg=(a,b)=>snapped('x',[a,b]).routing.legs[0];
  let own=(await call('/api/routes/swap',OWNER)).body;
  own=(await call('/api/routes/swap',OWNER,{method:'PUT',body:{...own,lines:[{id:'o',routing:{anchors:[C,D],legs:[leg(C,D)]}}],baseUpdatedAt:own.updatedAt}})).body;
  let cur=(await call('/api/collab/'+g.id,EDITOR)).body;const S=cur.lines[0].routing.legs[0];
  // The editor extends the owner's line (so may take it away later) and keeps their own copy of the owner's stretch.
  cur=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[{id:'o',routing:{anchors:[C,D,A],legs:[S,leg(D,A)]}},{id:'e',routing:{anchors:[C,D],legs:[S]}}],baseUpdatedAt:cur.updatedAt}})).body;
  assert.deepEqual(cur.lines.map(l=>l.routing.legs.map(x=>x.by)),[[OWNER,EDITOR],[EDITOR]]);
  // Taking the owner's line away, with only the editor's own copy left: refused (the owner's stretch would be gone).
  const r=await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[cur.lines[1]],baseUpdatedAt:cur.updatedAt}});
  assert.equal(r.status,403);
  // Attaching to a line the owner only started, the point kept exactly, then drawing on: fine. Moving it: refused, said so.
  own=(await call('/api/routes/swap',OWNER)).body;
  own=(await call('/api/routes/swap',OWNER,{method:'PUT',body:{...own,lines:[...own.lines,{id:'s',routing:{anchors:[B],legs:[]}}],baseUpdatedAt:own.updatedAt}})).body;
  cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  const kept=cur.lines.filter(l=>l.id!=='s'&&l.id!=='e');
  const ok=await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:[...kept,{id:'s',routing:{anchors:[A,B,C],legs:[leg(A,B),leg(B,C)]}}],baseUpdatedAt:cur.updatedAt}});
  assert.equal(ok.status,200);
  cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  own=(await call('/api/routes/swap',OWNER)).body;
  own=(await call('/api/routes/swap',OWNER,{method:'PUT',body:{...own,lines:[...own.lines,{id:'t',routing:{anchors:[D],legs:[]}}],baseUpdatedAt:own.updatedAt}})).body;
  cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  const moved=await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines:cur.lines.map(l=>l.id==='t'?{id:'t',routing:{anchors:[C],legs:[]}}:l),baseUpdatedAt:cur.updatedAt}});
  assert.equal(moved.status,403);assert.match(JSON.stringify(moved.body),/move or remove the line/);
});

test('shared lines: a line just started (no stretch yet) is its starter’s: others draw on from it, but cannot move or remove it',async()=>{
  await call('/api/routes/started',OWNER,{method:'PUT',body:snapped('Started',[A,B])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'started'},level:'edit'}})).body;
  const leg=(a,b)=>snapped('x',[a,b]).routing.legs[0];
  let own=(await call('/api/routes/started',OWNER)).body;
  own=(await call('/api/routes/started',OWNER,{method:'PUT',body:{...own,lines:[{id:'first',routing:{anchors:[C],legs:[]}},{id:'empty',routing:{anchors:[],legs:[]}}],baseUpdatedAt:own.updatedAt}})).body;
  let cur=(await call('/api/collab/'+g.id,EDITOR)).body;const [first,empty]=cur.lines;
  const save=lines=>call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...cur,lines,baseUpdatedAt:cur.updatedAt}});
  assert.equal((await save([])).status,403,'removing both');
  assert.equal((await save([first])).status,403,'removing the one with no point yet');
  assert.equal((await save([empty])).status,403,'removing the one with its first point');
  assert.equal((await save([{id:'first',routing:{anchors:[D],legs:[]}},empty])).status,403,'moving its first point');
  // Drawing on from the owner's first point is fine: the stretch is the editor's, the line still the owner's.
  const drawn=await save([{id:'first',routing:{anchors:[C,D],legs:[leg(C,D)]}},empty]);
  assert.equal(drawn.status,200);assert.deepEqual([drawn.body.lines[0].by,drawn.body.lines[0].routing.legs[0].by],[OWNER,EDITOR]);
  // The editor's own just-started line is theirs to remove; the route's owner may remove anyone's.
  cur=drawn.body;const added=await save([...cur.lines,{id:'ed',routing:{anchors:[B],legs:[]}}]);assert.equal(added.status,200);
  cur=added.body;assert.equal((await save(cur.lines.slice(0,2))).status,200);
  own=(await call('/api/routes/started',OWNER)).body;
  assert.equal((await call('/api/routes/started',OWNER,{method:'PUT',body:{...own,lines:[],baseUpdatedAt:own.updatedAt}})).status,200);
});

test('a link viewer sees the route, not planning lines or members’ logins',async()=>{
  const link=(await call('/api/shares',OWNER,{method:'POST',body:{scope:{kind:'routes',id:'meta'}}})).body;
  const seen=(await call('/api/shared',null,{headers:{Authorization:'Bearer '+link.token}})).body.documents[0];
  assert.equal(seen.lines,undefined);assert.equal(seen.editedBy,undefined);assert.ok(seen.routing.legs.every(l=>l.by===undefined));
});

test('lines count toward the route’s size limit even on a route with no routing',async()=>{
  const big=Array.from({length:60000},(_,i)=>({lat:37+i*1e-6,lng:-119}));
  const r=await call('/api/routes/huge',OWNER,{method:'PUT',body:{name:'Huge',points:[A,B],checkpoints:[],lines:[{id:'a',routing:{anchors:[big[0],big.at(-1)],legs:[{mode:'point',points:big}]}},{id:'b',routing:{anchors:[big[0],big.at(-1)],legs:[{mode:'point',points:big}]}}]}});
  assert.equal(r.status,400);
});

test('each person has a color: automatic and stable, or chosen from the palette; setting it never touches the name',async()=>{
  const s=(await call('/api/session',EDITOR)).body;assert.ok(s.palette.includes(s.user.color));
  assert.equal((await call('/api/session',EDITOR)).body.user.color,s.user.color,'stable');
  const other=s.palette.find(c=>c!==s.user.color);
  assert.equal((await call('/api/me',EDITOR,{method:'PUT',body:{color:other}})).body.color,other);
  assert.equal((await call('/api/session',EDITOR)).body.user.color,other);
  assert.equal((await call('/api/members',OWNER)).body.find(m=>m.login===EDITOR).color,other);
  assert.equal((await call('/api/me',EDITOR,{method:'PUT',body:{color:'#000000'}})).status,400,'only palette colors');
  assert.equal((await call('/api/session',EDITOR)).body.user.name,s.user.name);
  assert.equal((await call('/api/me',EDITOR,{method:'PUT',body:{color:''}})).body.color,s.user.color,'empty: back to automatic');
});

test('sharing again without a level (Share on several items) keeps an editor an editor',async()=>{
  const again=await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'ridge'}}});
  assert.equal(again.body.id,grantId);assert.equal(again.body.level,'edit');
  assert.equal((await call('/api/collab/'+grantId,EDITOR)).status,200);
});

test('an unchanged save of a shared draft is not a new version, and the draft flag stays the owner’s',async()=>{
  assert.equal((await call('/api/routes/sketch',OWNER,{method:'PUT',body:{...snapped('Sketch',[A,B,C]),draft:true}})).status,200);
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'sketch'},level:'edit'}})).body;
  const cur=(await call('/api/collab/'+g.id,EDITOR)).body;assert.equal(cur.draft,true);
  const {draft:_,...withoutDraft}=cur,again=await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...withoutDraft,baseUpdatedAt:cur.updatedAt}});
  assert.equal(again.body.updatedAt,cur.updatedAt);assert.equal((await call('/api/routes/sketch/edits',OWNER)).body.length,1);
  const changed=await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...withoutDraft,name:'Sketch 2',baseUpdatedAt:cur.updatedAt}});
  assert.equal(changed.body.draft,true);assert.equal(changed.body.name,'Sketch 2');
  // The owner's stale save names who changed it.
  assert.match((await call('/api/routes/sketch',OWNER,{method:'PUT',body:{...snapped('Old',[A,B]),baseUpdatedAt:cur.updatedAt}})).body.error,/changed this route/);
});

test('non-collaborators get 404 on every collaboration endpoint',async()=>{
  const viewGrant=(await call('/api/grants',OWNER)).body.find(g=>g.grantee===VIEWER).id;
  for(const [login,id] of [[OTHER,grantId],[VIEWER,grantId],[VIEWER,viewGrant],[OWNER,grantId],['stranger@example.com',grantId]]){
    for(const [path,method] of [['/api/collab/'+id,'GET'],['/api/collab/'+id,'PUT'],['/api/collab/'+id+'/edits','GET']]){
      const r=await call(path,login,{method,body:method==='PUT'?{...snapped('Hijack',[A,B]),baseUpdatedAt:'x'}:undefined});
      assert.ok([401,404].includes(r.status),`${login} ${method} ${path} → ${r.status}`);
    }
  }
  assert.equal((await call('/api/collab/not-a-grant',EDITOR)).status,404);
  assert.notEqual((await call('/api/routes/ridge',OWNER)).body.name,'Hijack');
  assert.equal((await call('/api/routes/ridge/edits',OTHER)).status,404,'history is private to the owner and editors');
});

test('the edit history names who saved and when, newest first',async()=>{
  const owners=(await call('/api/routes/ridge/edits',OWNER)).body,editors=(await call('/api/collab/'+grantId+'/edits',EDITOR)).body;
  assert.deepEqual(owners,editors);
  assert.deepEqual(owners.slice(0,2).map(e=>e.editor),[EDITOR,EDITOR]);
  assert.ok(owners.some(e=>e.editor===OWNER));assert.ok(owners.every(e=>e.editorName&&e.at));
  assert.ok(owners.every((e,i)=>!i||owners[i-1].at>=e.at));
});

test('dropping to view-only or revoking ends editing at once',async()=>{
  const cur=(await call('/api/collab/'+grantId,EDITOR)).body;
  assert.equal((await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'ridge'},level:'view'}})).body.id,grantId,'same grant, new level');
  assert.equal((await call('/api/collab/'+grantId,EDITOR,{method:'PUT',body:{...cur,name:'After downgrade',baseUpdatedAt:cur.updatedAt}})).status,404);
  assert.equal((await call('/api/collab/'+grantId,EDITOR)).status,404);
  assert.equal((await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'ridge'},level:'edit'}})).status,200);
  assert.equal((await call('/api/collab/'+grantId,EDITOR)).status,200,'edit again');
  assert.equal((await call('/api/grants/'+grantId,OWNER,{method:'DELETE'})).status,200);
  assert.equal((await call('/api/collab/'+grantId,EDITOR,{method:'PUT',body:{...cur,name:'After revoke',baseUpdatedAt:cur.updatedAt}})).status,404);
  assert.equal((await call('/api/collab/'+grantId,EDITOR)).status,404);
  assert.equal((await call('/api/routes/ridge',OWNER)).body.name,cur.name);
  assert.ok(!(await call('/api/shared-with-me',EDITOR)).body.some(d=>d.id==='ridge'&&d.canEdit));
});

test('deleting the route ends editing and clears its history',async()=>{
  await call('/api/routes/loop',OWNER,{method:'PUT',body:snapped('Loop',[A,B])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'loop'},level:'edit'}})).body;
  assert.equal((await call('/api/collab/'+g.id,EDITOR)).status,200);
  assert.equal((await call('/api/routes/loop',OWNER,{method:'DELETE'})).status,200);
  assert.equal((await call('/api/collab/'+g.id,EDITOR)).status,404);
  assert.equal((await call('/api/routes/loop/edits',OWNER)).status,404);
});

// A live stream, read as events. `next(type)` waits for the next event of that type (or fails after 3 s).
function stream(path,login){
  const events=[],waiters=[];let res,buf='',ended=false;
  const push=e=>{events.push(e);for(const w of [...waiters])if(w.type===e.event){waiters.splice(waiters.indexOf(w),1);clearTimeout(w.t);w.resolve(e.data);}};
  const ready=new Promise((resolve,reject)=>{const req=http.request({socketPath:socket,path,headers:{'Tailscale-User-Login':login}},r=>{res=r;resolve(r.statusCode);
    r.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\n\n'))>=0){const chunk=buf.slice(0,i);buf=buf.slice(i+2);const ev=/^event: (.*)$/m.exec(chunk)?.[1],data=/^data: (.*)$/m.exec(chunk)?.[1];if(ev)push({event:ev,data:JSON.parse(data)});}});
    r.on('end',()=>{ended=true;push({event:'end',data:null});});});req.on('error',reject);req.end();});
  return {ready,events,get ended(){return ended;},
    next:type=>{const seen=events.findIndex(e=>e.event===type&&!e.used);if(seen>=0){events[seen].used=true;return Promise.resolve(events[seen].data);}
      return new Promise((resolve,reject)=>{const w={type,resolve:d=>{const e=events.findLast(x=>x.event===type);if(e)e.used=true;resolve(d);}};w.t=setTimeout(()=>{waiters.splice(waiters.indexOf(w),1);reject(Error(`no ${type} event`));},3000);waiters.push(w);});},
    close:()=>res?.destroy()};
}

test('live: everyone with the route open hears of each save at once, and sees who else is there',async()=>{
  await call('/api/routes/live',OWNER,{method:'PUT',body:snapped('Live',[A,B,C])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'live'},level:'edit'}})).body;
  const mine=stream('/api/routes/live/live?client=owner-tab-1',OWNER);assert.equal(await mine.ready,200);
  const hello=await mine.next('hello');assert.equal(hello.updatedAt,(await call('/api/routes/live',OWNER)).body.updatedAt);
  assert.deepEqual(await mine.next('presence'),[]);
  const theirs=stream(`/api/collab/${g.id}/live?client=editor-tab-1`,EDITOR);assert.equal(await theirs.ready,200);await theirs.next('hello');
  const here=await mine.next('presence');assert.deepEqual(here.map(p=>p.login),[EDITOR]);
  assert.equal(here[0].client,undefined,'another tab’s id is never sent: it could be used to hide saves from it');
  assert.deepEqual((await theirs.next('presence')).map(p=>p.login),[OWNER]);
  // The editor touches a point: the owner sees where.
  assert.equal((await call(`/api/collab/${g.id}/presence`,EDITOR,{method:'POST',body:{client:'editor-tab-1',focus:B}})).body.ok,true);
  assert.deepEqual((await mine.next('presence'))[0].focus,B);
  assert.equal((await call(`/api/collab/${g.id}/presence`,EDITOR,{method:'POST',body:{client:'editor-tab-1',focus:{lat:999,lng:0}}})).status,400);
  // The editor saves: both streams hear the version, tagged with the saving client.
  const cur=(await call('/api/collab/'+g.id,EDITOR)).body;
  const saved=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...snapped('Live 2',[A,B,C,D]),baseUpdatedAt:cur.updatedAt,clientId:'editor-tab-1',overrode:OWNER,overrodeCount:2}})).body;
  const v=await mine.next('version');assert.equal(v.updatedAt,saved.updatedAt);assert.equal(v.editedBy,EDITOR);assert.equal(v.client,'editor-tab-1');
  assert.equal(v.overrode,OWNER);assert.equal(v.overrodeCount,2);
  assert.equal((await theirs.next('version')).updatedAt,saved.updatedAt);
  assert.equal(saved.clientId,undefined,'live tags are never stored');
  // The owner saves: the editor hears it too. Naming someone who cannot edit this route as "overrode" is dropped.
  const own=await call('/api/routes/live',OWNER,{method:'PUT',body:{...snapped('Live 3',[A,C,D]),baseUpdatedAt:saved.updatedAt,clientId:'owner-tab-1',overrode:OTHER}});
  const heard=await theirs.next('version');assert.equal(heard.updatedAt,own.body.updatedAt);assert.equal(heard.overrode,undefined);
  // Revoking closes the editor's stream at once; the owner's stays open and sees them leave.
  await call('/api/grants/'+g.id,OWNER,{method:'DELETE'});
  assert.equal((await theirs.next('gone')).reason,'access');await theirs.next('end');
  assert.deepEqual(await mine.next('presence'),[]);
  // Deleting the route ends the owner's stream too.
  await call('/api/routes/live',OWNER,{method:'DELETE'});assert.equal((await mine.next('gone')).reason,'deleted');
});

test('live: renaming a folder tells everyone with one of its routes open the new version',async()=>{
  await call('/api/routes/filed',OWNER,{method:'PUT',body:{...snapped('Filed',[A,B]),folder:'Trip'}});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'filed'},level:'edit'}})).body;
  const theirs=stream(`/api/collab/${g.id}/live?client=editor-tab-2`,EDITOR);assert.equal(await theirs.ready,200);await theirs.next('hello');
  assert.equal((await call('/api/folders',OWNER,{method:'PATCH',body:{name:'Trip',newName:'Trip 2'}})).body.updated,1);
  const v=await theirs.next('version'),now=(await call('/api/collab/'+g.id,EDITOR)).body;
  assert.equal(v.updatedAt,now.updatedAt);assert.equal(v.editedBy,OWNER);
  // The editor's next save, based on the version announced, is no conflict.
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...snapped('Filed 2',[A,B,C]),baseUpdatedAt:v.updatedAt}})).status,200);
  theirs.close();await call('/api/routes/filed',OWNER,{method:'DELETE'});
});

test('live: a stream or presence update outside your grant is refused',async()=>{
  await call('/api/routes/solo',OWNER,{method:'PUT',body:snapped('Solo',[A,B])});
  const view=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:VIEWER,scope:{kind:'routes',id:'solo'}}})).body;
  assert.equal(await stream(`/api/collab/${view.id}/live?client=viewer-tab-1`,VIEWER).ready,404,'view-only cannot join');
  assert.equal(await stream('/api/routes/solo/live?client=other-tab-1',OTHER).ready,404,'another library’s id is not found');
  assert.equal((await call(`/api/collab/${view.id}/presence`,VIEWER,{method:'POST',body:{client:'viewer-tab-1',focus:null}})).status,404);
  assert.equal(await stream('/api/routes/solo/live?client=x',OWNER).ready,400,'a client id is required');
  // Switching an editor to view-only closes their stream immediately.
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'solo'},level:'edit'}})).body,s=stream(`/api/collab/${g.id}/live?client=editor-tab-2`,EDITOR);
  assert.equal(await s.ready,200);await s.next('hello');
  await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'solo'},level:'view'}});
  assert.equal((await s.next('gone')).reason,'access');
});

// ---- Review fixes (Fable 5.2 / Astra 6.2, 2026-11-20) ----
test('a routed route is stored along its legs: a save cannot drop a bend or store a path its legs do not take',async()=>{
  const r=snapped('Bends',[A,B,C]),bent={...r,points:[A,C]};// the legs' bends left out of points
  const saved=(await call('/api/routes/bends',OWNER,{method:'PUT',body:bent})).body;
  assert.deepEqual(saved.points,r.points,'points follow the legs');assert.ok(saved.distance>0);
  // An out & back stores the way back too.
  const oab=(await call('/api/routes/bends',OWNER,{method:'PUT',body:{...r,outAndBack:true,baseUpdatedAt:saved.updatedAt}})).body;
  assert.equal(oab.points.length,r.points.length*2-1);assert.deepEqual(oab.points.at(-1),A);
  // A route needs a line: one route point and no legs is refused, whatever points say.
  assert.equal((await call('/api/routes/bends',OWNER,{method:'PUT',body:{name:'One',points:[A,B],routing:{anchors:[A],legs:[]},baseUpdatedAt:oab.updatedAt}})).status,400);
  // A save without legs but the same path (an older client renaming it) keeps the editable legs.
  const renamed=(await call('/api/routes/bends',OWNER,{method:'PUT',body:{name:'Renamed',points:oab.points,outAndBack:true,checkpoints:[],folder:'Trips',baseUpdatedAt:oab.updatedAt}})).body;
  assert.equal(renamed.name,'Renamed');assert.equal(renamed.routing?.anchors.length,3,'the legs survive a save that did not carry them');
  // One that omits the out & back flag too keeps the way back.
  const again=(await call('/api/routes/bends',OWNER,{method:'PUT',body:{name:'Renamed again',points:oab.points,checkpoints:[],baseUpdatedAt:renamed.updatedAt}})).body;
  assert.equal(again.outAndBack,true);assert.deepEqual(again.points,oab.points,'the return half survives');
});

test('points stored from the legs keep their height and time, waypoints keep their ids, and kept legs are checked again',async()=>{
  const r=snapped('Hike as route',[A,B]),points=r.points.map((p,i)=>({...p,altitude:1000+i,time:new Date(Date.UTC(2026,5,1,8,0,i)).toISOString()}));
  const saved=(await call('/api/routes/heights',OWNER,{method:'PUT',body:{...r,points,checkpoints:[{id:'wCamp',...B,name:'Camp'},{id:'bad id!',...A,name:'Start'}]}})).body;
  assert.deepEqual(saved.points,points,'height and time stay with each point');
  assert.deepEqual(saved.checkpoints.map(c=>c.id),['wCamp',undefined]);
  // An older client renames it and turns on out & back without sending the legs: the legs it keeps are checked again,
  // so the stored path is doubled too, never one way under an out & back.
  const out=(await call('/api/routes/heights',OWNER,{method:'PUT',body:{name:'Renamed',points:saved.points,checkpoints:saved.checkpoints,folder:'Trips',outAndBack:true,baseUpdatedAt:saved.updatedAt}})).body;
  assert.equal(out.outAndBack,true);assert.equal(out.routing.anchors.length,2);assert.equal(out.points.length,points.length*2-1);
  // The way back passes the same points again: their heights, but no times (times never run backwards).
  const back=out.points.slice(points.length);assert.ok(back.every(p=>p.time===undefined&&Number.isFinite(p.altitude)));assert.deepEqual(out.points.slice(0,points.length),points);
});

test('with people editing it, an owner save must name the version it started from',async()=>{
  const first=(await call('/api/routes/shared-loop',OWNER,{method:'PUT',body:snapped('Shared loop',[A,B,C])})).body;
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'shared-loop'},level:'edit'}})).body;
  const edited=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...snapped('Editor version',[A,B,C,D]),baseUpdatedAt:first.updatedAt}})).body;
  // An older client sends the owner's stale route with no version: refused, the editor's save stands.
  const stale=await call('/api/routes/shared-loop',OWNER,{method:'PUT',body:snapped('Owner stale',[A,B])});
  assert.equal(stale.status,409);assert.equal(stale.body.current.name,'Editor version');
  assert.equal((await call('/api/routes/shared-loop',OWNER)).body.updatedAt,edited.updatedAt);
  // Against the current version it saves.
  assert.equal((await call('/api/routes/shared-loop',OWNER,{method:'PUT',body:{...snapped('Owner',[A,B]),baseUpdatedAt:edited.updatedAt}})).status,200);
  // An editor's save that leaves out the legs keeps them too.
  const now=(await call('/api/collab/'+g.id,EDITOR)).body;
  const kept=(await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{name:'Owner, renamed',points:now.points,checkpoints:[],baseUpdatedAt:now.updatedAt}})).body;
  assert.equal(kept.routing?.anchors.length,2);
});

test('live: a phone that stops reading is dropped instead of piling up output on the server',async()=>{
  const {Live}=await import('../lib/live.mjs');const {EventEmitter}=await import('node:events');
  const live=new Live({heartbeat:1e9});clearInterval(live.timer);
  const res=Object.assign(new EventEmitter(),{writableLength:0,destroyed:false,writableEnded:false,writeHead(){},end(){this.writableEnded=true;},
    write(t){this.writableLength+=t.length;},destroy(){this.destroyed=true;this.emit('close');}});
  const conn=live.join('room',new EventEmitter(),res,{login:'a',name:'A',color:'#1971c2',client:'client-1',check:()=>true,hello:{}});
  assert.ok(conn);assert.equal(live.size,1);
  for(let i=0;i<2000&&!res.destroyed;i++)live.broadcast('room','version',{updatedAt:'x'.repeat(200)});
  assert.ok(res.destroyed,'a stream that never drains is closed');assert.equal(live.size,0);
});

test('live: the person something is shared with is told at once, in every open tab, and no one else is',async()=>{
  await call('/api/routes/notice',OWNER,{method:'PUT',body:snapped('Whitney notice',[A,B])});
  const mine=stream('/api/me/live?client=editor-tab-1',EDITOR),other=stream('/api/me/live?client=other-tab-1',OTHER);
  assert.equal(await mine.ready,200);assert.equal(await other.ready,200);await mine.next('hello');
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'notice'},level:'edit'}})).body;
  assert.equal(g.changed,undefined,'the response is the grant, as before');
  const told=await mine.next('shared');
  assert.deepEqual({...told},{grantId:g.id,level:'edit',kind:'routes',name:'Whitney notice',sharedBy:OWNER,sharedByName:told.sharedByName});
  // Sharing again at the same level tells no one; a new level does.
  await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'notice'},level:'edit'}});
  await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'notice'},level:'view'}});
  assert.equal((await mine.next('shared')).level,'view');assert.equal(mine.events.filter(e=>e.event==='shared').length,2);
  await call('/api/grants/'+g.id,OWNER,{method:'DELETE'});assert.equal((await mine.next('unshared')).grantId,g.id);
  assert.equal(other.events.some(e=>e.event==='shared'||e.event==='unshared'),false,'never anyone else');
  // Signed out (no identity): no stream.
  assert.equal(await stream('/api/me/live?client=nobody-tab-1','').ready,401);
  mine.close();other.close();
});

test('suggestions: someone who may only suggest sends their version; the owner sees it, declines or accepts parts, and they get the credit',async()=>{
  const first=(await call('/api/routes/suggest',OWNER,{method:'PUT',body:snapped('Suggest',[A,B,C])})).body;
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'suggest'},level:'suggest'}})).body;
  assert.equal(g.level,'suggest');
  assert.equal((await call('/api/shared-with-me',EDITOR)).body.find(d=>d.id==='suggest').canSuggest,true);
  // Only a single route can be shared this way.
  assert.equal((await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{folder:'Trips'},level:'suggest'}})).status,400);
  const opened=(await call('/api/collab/'+g.id,EDITOR)).body;assert.equal(opened.canSuggest,true);assert.equal(opened.canEdit,undefined);
  // Never a direct save.
  assert.equal((await call('/api/collab/'+g.id,EDITOR,{method:'PUT',body:{...snapped('X',[A,B]),baseUpdatedAt:opened.updatedAt}})).status,403);
  // Their version, live to the owner.
  const owner=stream('/api/routes/suggest/live?client=owner-suggest-1',OWNER);await owner.next('hello');
  // Only the owner hears of suggestions (an editor on the same route does not).
  const g2=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:VIEWER,scope:{kind:'routes',id:'suggest'},level:'edit'}})).body;
  const other=stream('/api/collab/'+g2.id+'/live?client=viewer-suggest-1',VIEWER);await other.next('hello');
  // A suggestion always carries route points and legs; the save history is for editors.
  assert.equal((await call('/api/collab/'+g.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:opened.updatedAt,checkpoints:[]}})).status,400);
  assert.equal((await call('/api/collab/'+g.id+'/edits',EDITOR)).status,404);
  const mine=snapped('Suggest',[A,B,C,D]);
  const sent=await call('/api/collab/'+g.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:opened.updatedAt,routing:mine.routing,checkpoints:[{id:'wLake',...D,name:'Lake'}]}});
  assert.equal(sent.status,200);assert.equal(sent.body.proposal.routing.anchors.length,4);
  assert.equal((await owner.next('proposal')).author,EDITOR);
  assert.equal((await call('/api/routes/suggest',OWNER)).body.updatedAt,first.updatedAt,'the route itself is unchanged');
  let list=(await call('/api/routes/suggest/proposals',OWNER)).body;
  assert.equal(list.length,1);assert.equal(list[0].author,EDITOR);assert.equal(list[0].base.routing.anchors.length,3);assert.ok(list[0].authorName);
  assert.equal((await call('/api/collab/'+g.id,EDITOR)).body.proposal.checkpoints[0].name,'Lake','their suggestion comes back to them');
  // Others: nothing. Declining a section is remembered.
  assert.equal((await call('/api/routes/suggest/proposals',OTHER)).status,404);
  list=(await call('/api/routes/suggest/proposals/'+encodeURIComponent(EDITOR)+'/decline',OWNER,{method:'POST',body:{keys:['abc123']}})).body;
  assert.deepEqual(list[0].declined,['abc123']);
  // Drawing the same leg yourself, without accepting it from them, is yours.
  const ownDraw=(await call('/api/routes/suggest',OWNER,{method:'PUT',body:{...snapped('Suggest',[A,B,C,D]),baseUpdatedAt:first.updatedAt}})).body;
  assert.equal(ownDraw.routing.legs[2].by,OWNER);
  const back=(await call('/api/routes/suggest',OWNER,{method:'PUT',body:{...snapped('Suggest',[A,B,C]),baseUpdatedAt:ownDraw.updatedAt}})).body;
  // Accepting it from their suggestion: the leg they added is theirs; the route's own legs they sent back are not.
  const accepted=(await call('/api/routes/suggest',OWNER,{method:'PUT',body:{...snapped('Suggest',[A,B,C,D]),acceptedFrom:[EDITOR],baseUpdatedAt:back.updatedAt}})).body;
  assert.equal(accepted.routing.legs[2].by,EDITOR);assert.equal(accepted.routing.legs[0].by,OWNER);assert.equal(accepted.routing.legs[1].by,OWNER);
  // A suggestion against an older version must be merged first; on the new version, what was declined stays declined.
  assert.equal((await call('/api/collab/'+g.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:opened.updatedAt,routing:mine.routing,checkpoints:[]}})).status,409);
  await call('/api/collab/'+g.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:accepted.updatedAt,routing:snapped('S',[A,B,C,D,B]).routing,checkpoints:[]}});
  assert.deepEqual((await call('/api/routes/suggest/proposals',OWNER)).body[0].declined,['abc123']);
  // A suggestion that changes nothing is no suggestion.
  const now=(await call('/api/collab/'+g.id,EDITOR)).body;
  assert.equal((await call('/api/collab/'+g.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:now.updatedAt,routing:now.routing,checkpoints:now.checkpoints}})).body.proposal,null);
  assert.deepEqual((await call('/api/routes/suggest/proposals',OWNER)).body,[]);
  const resend=()=>call('/api/collab/'+g.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:now.updatedAt,routing:snapped('S',[A,B]).routing,checkpoints:[]}});
  // No longer allowed to suggest (made view-only, revoked, or they leave): their suggestion goes with it.
  await resend();assert.equal((await call('/api/routes/suggest/proposals',OWNER)).body.length,1);
  await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'suggest'},level:'view'}});
  assert.deepEqual((await call('/api/routes/suggest/proposals',OWNER)).body,[]);
  await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'suggest'},level:'suggest'}});
  await resend();await call('/api/shared-with-me/'+g.id,EDITOR,{method:'DELETE'});
  const g3=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'suggest'},level:'suggest'}})).body;
  assert.deepEqual((await call('/api/routes/suggest/proposals',OWNER)).body,[],'leaving the share took it');
  await call('/api/collab/'+g3.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:now.updatedAt,routing:snapped('S',[A,B]).routing,checkpoints:[]}});
  assert.equal((await call('/api/routes/suggest/proposals',OWNER)).body.length,1);
  await call('/api/grants/'+g3.id,OWNER,{method:'DELETE'});
  assert.deepEqual((await call('/api/routes/suggest/proposals',OWNER)).body,[]);
  assert.equal((await call('/api/collab/'+g3.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:now.updatedAt,routing:mine.routing,checkpoints:[]}})).status,404);
  assert.equal(other.events.some(e=>e.event==='proposal'),false,'an editor never hears of suggestions');
  owner.close();other.close();
});
test('suggestions: clearing one that is done with never removes a newer one sent meanwhile',async()=>{
  await call('/api/routes/done-with',OWNER,{method:'PUT',body:snapped('Done with',[A,B,C])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'done-with'},level:'suggest'}})).body;
  const opened=(await call('/api/collab/'+g.id,EDITOR)).body,send=anchors=>call('/api/collab/'+g.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:opened.updatedAt,routing:snapped('x',anchors).routing,checkpoints:[]}});
  const list=async()=>(await call('/api/routes/done-with/proposals',OWNER)).body,path='/api/routes/done-with/proposals/'+encodeURIComponent(EDITOR);
  await send([A,B,C,D]);const [seen]=await list();
  // The owner's page is about to clear the one it saw; the person sends a newer one first.
  await new Promise(r=>setTimeout(r,5));await send([A,B,D]);
  const after=(await call(path+'?updated='+encodeURIComponent(seen.updated),OWNER,{method:'DELETE'})).body;
  assert.equal(after.length,1,'the newer suggestion is still there');assert.deepEqual(after[0].routing.anchors,[A,B,D]);
  // The one it has seen is cleared; without a version, whatever is there (the owner dismissing it).
  assert.equal((await call(path+'?updated='+encodeURIComponent(after[0].updated),OWNER,{method:'DELETE'})).body.length,0);
  await send([A,B,D]);assert.equal((await call(path,OWNER,{method:'DELETE'})).body.length,0);
});

test('activity: the owner hears at once that a suggestion is waiting, and how many changes are still to decide',async()=>{
  const r=(await call('/api/routes/activity',OWNER,{method:'PUT',body:snapped('Activity',[A,B,C])})).body;
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'activity'},level:'suggest'}})).body;
  const tabs=stream('/api/me/live?client=owner-activity-1',OWNER);await tabs.next('hello');
  await call('/api/collab/'+g.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:r.updatedAt,routing:snapped('S',[A,B,C,D]).routing,checkpoints:[{id:'wX',...D,name:'Camp'}]}});
  await tabs.next('activity');
  let a=(await call('/api/route-activity',OWNER)).body.find(x=>x.id==='activity');
  assert.equal(a.count,2,'one stretch and one waypoint');assert.equal(a.people[0].login,EDITOR);assert.equal(a.people[0].count,2);
  // Nobody else sees it; once all is declined it is gone.
  assert.equal((await call('/api/route-activity',EDITOR)).body.some(x=>x.id==='activity'),false);
  const list=(await call('/api/routes/activity/proposals',OWNER)).body,{proposalSections,waypointSuggestions}=await import('../public/route-merge.js');
  const keys=[...proposalSections(list[0].base.routing,list[0].routing).map(s=>s.key),...waypointSuggestions(list[0].base.checkpoints,list[0].checkpoints).map(w=>w.key)];
  await call('/api/routes/activity/proposals/'+encodeURIComponent(EDITOR)+'/decline',OWNER,{method:'POST',body:{keys}});
  await tabs.next('activity');
  assert.equal((await call('/api/route-activity',OWNER)).body.some(x=>x.id==='activity'),false);
  // Changing who may suggest (here: stopping the share) tells your tabs too, so chips and the people icon follow.
  await call('/api/grants/'+g.id,OWNER,{method:'DELETE'});await tabs.next('activity');
  tabs.close();
});

test('a suggestion on a route drawn without legs (an import) is compared as its hand-drawn legs',async()=>{
  const r=snapped('Imported',[A,B,C]);delete r.routing;
  const saved=(await call('/api/routes/imported',OWNER,{method:'PUT',body:r})).body;
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'imported'},level:'suggest'}})).body;
  const sent=await call('/api/collab/'+g.id+'/proposal',EDITOR,{method:'POST',body:{baseUpdatedAt:saved.updatedAt,routing:snapped('S',[A,B,C,D]).routing,checkpoints:[]}});
  assert.equal(sent.status,200);assert.ok(sent.body.proposal.base.routing.anchors.length>=2,'the base has route points to compare with');
});

// Alex 2026-11-21: starting a live session must not need points first. A blank route saves and shares; whoever joins
// draws on it, and the owner can clear it back to blank.
test('a blank route can be saved, shared for editing and drawn on by the editor',async()=>{
  const blank=await call('/api/routes/blank-plan',OWNER,{method:'PUT',body:{name:'Plan together',points:[],checkpoints:[],routing:{anchors:[],legs:[]}}});
  assert.equal(blank.status,200);assert.deepEqual(blank.body.points,[]);assert.equal(blank.body.routing,undefined);
  const g=await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'blank-plan'},level:'edit'}});assert.equal(g.status,200);
  const opened=(await call('/api/collab/'+g.body.id,EDITOR)).body;assert.deepEqual(opened.points,[]);
  const drawn=await call('/api/collab/'+g.body.id,EDITOR,{method:'PUT',body:{...snapped('Plan together',[A,B]),folder:'',baseUpdatedAt:opened.updatedAt}});
  assert.equal(drawn.status,200);assert.equal(drawn.body.points.length,12);
  const back=await call('/api/routes/blank-plan',OWNER,{method:'PUT',body:{name:'Plan together',points:[],checkpoints:[],baseUpdatedAt:drawn.body.updatedAt}});
  assert.equal(back.status,200);assert.deepEqual(back.body.points,[]);
  // A suggestion on a blank route reaches the owner (its base is the empty route, not missing).
  const sg=await call('/api/grants',OWNER,{method:'POST',body:{grantee:VIEWER,scope:{kind:'routes',id:'blank-plan'},level:'suggest'}});assert.equal(sg.status,200);
  const sOpened=(await call('/api/collab/'+sg.body.id,VIEWER)).body;
  const sent=await call('/api/collab/'+sg.body.id+'/proposal',VIEWER,{method:'POST',body:{routing:snapped('x',[A,B]).routing,checkpoints:[],baseUpdatedAt:sOpened.updatedAt}});
  assert.equal(sent.status,200,JSON.stringify(sent.body));assert.ok(sent.body.proposal,'stored');assert.deepEqual(sent.body.proposal.base.routing,{anchors:[],legs:[]});
});

test('an owner who leaves the server takes their edit grants with them',async()=>{
  await call('/api/routes/camp',OWNER,{method:'PUT',body:snapped('Camp',[A,B])});
  const g=(await call('/api/grants',OWNER,{method:'POST',body:{grantee:EDITOR,scope:{kind:'routes',id:'camp'},level:'edit'}})).body;
  assert.equal((await call('/api/collab/'+g.id,EDITOR)).status,200);
  await stop();await start([EDITOR,VIEWER,OTHER]);
  assert.equal((await call('/api/collab/'+g.id,EDITOR)).status,404);
});

