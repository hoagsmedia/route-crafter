import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

test('a full RIDB export replaces legacy raw atomically and failed downloads or builds preserve published files',t=>{
  const dir=mkdtempSync(join(tmpdir(),'ridb-export-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=rel=>fileURLToPath(new URL(rel,import.meta.url));
  execFileSync('python3',['-B',path('./fixtures/ridb/check-export.py'),dir,path('../cluster/ridb/refresh-export.py')],
    {stdio:'pipe'});
});
