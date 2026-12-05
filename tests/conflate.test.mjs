import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';

// cluster/trails/conflate.py merges Forest Service trails into the OpenStreetMap network; its tests are Python.
test('Forest Service trails merge without doubling a trail (cluster/trails/test_conflate.py)',()=>{
  const r=spawnSync('python3',[join(import.meta.dirname,'../cluster/trails/test_conflate.py')],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr||r.stdout);
});

// cluster/trails/display.py builds the map's one trail layer, overlaps cleaned up; trails.py serves it.
test('One clean trail layer: overlaps found and drawn once (cluster/trails/test_display.py)',()=>{
  const r=spawnSync('python3',[join(import.meta.dirname,'../cluster/trails/test_display.py')],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr||r.stdout);
});

// cluster/trails/names.py indexes trail names for map search; trails.py serves them at /names.
test('Trail names searchable anywhere in coverage (cluster/trails/test_names.py)',()=>{
  const r=spawnSync('python3',[join(import.meta.dirname,'../cluster/trails/test_names.py')],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr||r.stdout);
});

// cluster/trails/water.py finds named lakes and ponds; names.py indexes them with the trails.
test('Lakes and ponds searchable by name (cluster/trails/test_water.py)',()=>{
  const r=spawnSync('python3',[join(import.meta.dirname,'../cluster/trails/test_water.py')],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr||r.stdout);
});
