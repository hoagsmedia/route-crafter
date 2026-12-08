import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildDark} from '../scripts/build-dark-css.mjs';
test('public/dark.css is generated from the current night-mode rules (run node scripts/build-dark-css.mjs)',()=>{
  const css=readFileSync(new URL('../public/style.css',import.meta.url),'utf8'),dark=readFileSync(new URL('../public/dark.css',import.meta.url),'utf8');
  assert.equal(dark,buildDark(css));
  assert.ok(!/#map\b|canvas/.test(dark),'dark mode leaves the map alone');
});

test('night helper text meets 4.5:1 on the panel and under the red map tint',()=>{
  const css=readFileSync(new URL('../public/style.css',import.meta.url),'utf8');
  const palette=css.match(/body\.shell\.night\{(--night-bg:[^}]+)\}/)[1];
  const colors=Object.fromEntries([...palette.matchAll(/--night-(\w+):(#[\da-f]{3,6})/g)].map(([,key,hex])=>[key,hex]));
  function luminance(hex,tinted){
    const channels=hex.slice(1).match(/../g).map((pair,i)=>{
      const value=tinted&&i>0?0:parseInt(pair,16)/255;
      return value<=.04045?value/12.92:((value+.055)/1.055)**2.4;
    });
    return channels[0]*.2126+channels[1]*.7152+channels[2]*.0722;
  }
  for(const surface of [colors.surface,colors.raised])for(const tinted of [false,true]){
    const ratio=(luminance(colors.dim,tinted)+.05)/(luminance(surface,tinted)+.05);
    assert.ok(ratio>=4.5,`night helper contrast ${ratio.toFixed(2)}:1 on ${surface} (red tint ${tinted})`);
  }
});
