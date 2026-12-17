import {parentPort} from 'node:worker_threads';
import {PNG} from 'pngjs';
import {enlarge,joinTiles} from './terrain.mjs';
import {mend,metresPerPixel} from '../public/dem.js';

// Transferring a view's whole backing store would include (and detach) unrelated bytes.
export function rgbaBuffer({buffer,byteOffset,byteLength}){
  return byteOffset===0&&byteLength===buffer.byteLength?buffer:buffer.slice(byteOffset,byteOffset+byteLength);
}

parentPort?.on('message',({id,kind,bytes,z,x,y,d,join})=>{
  try{if(join){parentPort.postMessage({id,bytes:joinTiles(join.map(b=>PNG.sync.read(Buffer.from(b))))});return;}
    let png=PNG.sync.read(Buffer.from(bytes));
    if(kind==='validate'||kind==='decode'){
      if(png.width!==256||png.height!==256)throw Error('Invalid terrain dimensions.');
      if(kind==='validate')parentPort.postMessage({id});
      else{
        const rgba=rgbaBuffer(png.data);
        parentPort.postMessage({id,bytes:rgba},[rgba]);
      }
      return;
    }
    if(d){bytes=enlarge(png,d,x&((1<<d)-1),y&((1<<d)-1));png=PNG.sync.read(bytes);}
    if(mend(png.data,metresPerPixel(z,y)))bytes=PNG.sync.write(png);
    parentPort.postMessage({id,bytes});
  }catch(e){parentPort.postMessage({id,error:e.message});}
});
