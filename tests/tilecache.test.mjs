import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {TileStore,MONTH} from '../lib/tilecache.mjs';

const tile=n=>Buffer.alloc(n,1);

test('the store keeps tiles under its budget by dropping the least recently used, not the oldest fetched',()=>{
  let t=1000;const db=new DatabaseSync(':memory:'),store=new TileStore(db,'tiles',{budget:320,now:()=>t});
  store.put('a',tile(100));t++;store.put('b',tile(100));t++;store.put('c',tile(100));t++;
  assert.ok(store.get('a'));store.flush();t++;// 'a' was looked at again, so 'b' is now the least used
  store.put('d',tile(100));
  const kept=db.prepare('SELECT key FROM tiles ORDER BY key').all().map(r=>r.key);
  assert.deepEqual(kept,['a','c','d']);assert.equal(store.bytes,300);
});

test('a tile is fresh for a month, then marked stale (still served)',()=>{
  let t=0;const store=new TileStore(new DatabaseSync(':memory:'),'tiles',{now:()=>t});
  store.put('k',tile(10));t=MONTH-1;assert.equal(store.get('k').stale,false);t=MONTH+1;const hit=store.get('k');assert.equal(hit.stale,true);assert.equal(hit.body.length,10);
});

test('a short disk shrinks the budget to what fits above its floor',()=>{
  const store=new TileStore(new DatabaseSync(':memory:'),'tiles',{budget:10000,minFree:500,dir:'/'});
  let free=2000;store.free=()=>free;
  for(let i=0;i<10;i++)store.put('t'+i,tile(100));assert.equal(store.bytes,1000);
  free=400;store.put('x',tile(100));// 100 below the floor: the store gives up enough of itself to get back above it
  assert.ok(store.bytes<=1000*.95,`kept ${store.bytes}`);assert.ok(store.get('x'),'the new tile stays');
});

test('a table from before sizes were kept is measured and carried over',()=>{
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE old_tiles (key TEXT PRIMARY KEY, body BLOB NOT NULL, fetched INTEGER NOT NULL)');
  db.prepare('INSERT INTO old_tiles VALUES (?,?,?)').run('a',tile(42),5);
  const store=new TileStore(db,'old_tiles');assert.equal(store.bytes,42);assert.equal(db.prepare('SELECT used FROM old_tiles').get().used,5);
});

test('a failed last-use batch rolls back cleanly and the whole batch can be retried',()=>{
  let now=1;const db=new DatabaseSync(':memory:'),store=new TileStore(db,'tiles',{now:()=>now});
  for(const key of ['a','b']){store.put(key,tile(8));store.get(key);}now++;
  db.exec("CREATE TRIGGER interrupt BEFORE UPDATE OF used ON tiles WHEN OLD.key='b' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  assert.throws(()=>store.flush(),/interrupted/);
  const used=()=>db.prepare('SELECT used FROM tiles ORDER BY key').all().map(r=>r.used);
  assert.deepEqual(used(),[1,1]);db.exec('DROP TRIGGER interrupt');store.flush();assert.deepEqual(used(),[2,2]);
});

test('empty results consume budget, including negative results kept before the upgrade',()=>{
  const db=new DatabaseSync(':memory:');const store=new TileStore(db,'tiles',{budget:300});
  for(let i=0;i<10;i++)store.put('empty'+i,Buffer.alloc(0));
  assert.ok(db.prepare('SELECT count(*) AS n FROM tiles').get().n<=2);
  db.exec('UPDATE tiles SET size=0');assert.ok(new TileStore(db,'tiles').bytes>0);db.close();
});
