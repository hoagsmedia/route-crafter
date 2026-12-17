import test from 'node:test';
import {execFileSync} from 'node:child_process';

for(const [module,behavior] of [
  ['conflate','Forest Service trails merge without doubling a mapped trail'],
  ['display','the map draws overlapping trails once'],
  ['names','trail names are searchable throughout the coverage area'],
  ['water','lakes and ponds are searchable by name'],
]){
  test(behavior,()=>{
    execFileSync('python3',['-B',`test_${module}.py`],{
      cwd:new URL('../cluster/trails/',import.meta.url),stdio:'pipe'
    });
  });
}
