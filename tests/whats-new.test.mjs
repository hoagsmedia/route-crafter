import test from 'node:test';
import assert from 'node:assert/strict';
import {HISTORY} from '../public/whats-new.js';

test("What's new lists each day once, newest first, with something new on every day", () => {
  assert.ok(HISTORY.length>0);
  const dates=HISTORY.map(e=>e.date);
  assert.deepEqual(dates,[...dates].sort().reverse(),'newest first');
  assert.equal(new Set(dates).size,dates.length,'one entry per day');
  for(const e of HISTORY){
    assert.match(e.date,/^\d{4}-\d{2}-\d{2}$/);
    assert.equal(new Date(e.date+'T12:00:00Z').toISOString().slice(0,10),e.date,'a real calendar day');
    assert.ok(e.title.trim(),e.date);
    assert.ok(e.items.length&&e.items.every(t=>typeof t==='string'&&t.trim()),e.date);
  }
});
