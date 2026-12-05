import {parentPort} from 'node:worker_threads';
import {PNG} from 'pngjs';
import {enlarge,joinTiles} from './terrain.mjs';
import {mend,metresPerPixel} from '../public/dem.js';

parentPort.on('message',({id,bytes,z,x,y,d,join})=>{
  try{if(join){parentPort.postMessage({id,bytes:joinTiles(join.map(b=>PNG.sync.read(Buffer.from(b))))});return;}
    let png=PNG.sync.read(Buffer.from(bytes));
    if(d){bytes=enlarge(png,d,x&((1<<d)-1),y&((1<<d)-1));png=PNG.sync.read(bytes);}
    if(mend(png.data,metresPerPixel(z,y)))bytes=PNG.sync.write(png);
    parentPort.postMessage({id,bytes});
  }catch(e){parentPort.postMessage({id,error:e.message});}
});
