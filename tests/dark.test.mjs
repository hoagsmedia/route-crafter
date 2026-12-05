import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildDark} from '../scripts/build-dark-css.mjs';
test('public/dark.css is generated from the current night-mode rules (run node scripts/build-dark-css.mjs)',()=>{
  const css=readFileSync(new URL('../public/style.css',import.meta.url),'utf8'),dark=readFileSync(new URL('../public/dark.css',import.meta.url),'utf8');
  assert.equal(dark,buildDark(css));
  assert.ok(!/#map\b|canvas/.test(dark),'dark mode leaves the map alone');
});
