import {spawn} from 'node:child_process';
import {once} from 'node:events';

// Wait for every configured listener, even when the startup messages arrive in separate chunks.
export async function startServer(env){
  const expected=[env.SOCKET_PATH?'Unix socket':'Route Crafter: http://'];
  if(env.PROXY_PORT)expected.push('Caddy listener');
  if(env.PUBLIC_PORT)expected.push('Google listener');
  const child=spawn(process.execPath,['server.mjs'],{
    cwd:new URL('../../',import.meta.url),
    env:{...process.env,SOCKET_PATH:'',PROXY_PORT:'',PUBLIC_PORT:'',HOST:'127.0.0.1',...env},
    stdio:['ignore','pipe','pipe']
  });
  let output='',errors='';
  child.stderr.on('data',chunk=>{errors+=chunk;});
  await new Promise((resolve,reject)=>{
    child.once('error',reject);
    const failed=code=>reject(Error('Server exited '+code+' before startup: '+errors));
    child.once('close',failed);
    child.stdout.on('data',chunk=>{
      output+=chunk;
      if(expected.every(message=>output.includes(message))){
        child.off('close',failed);
        resolve();
      }
    });
  });
  return child;
}

export async function stopServer(child){
  if(!child || child.exitCode!==null || child.signalCode!==null)return;
  const exited=once(child,'exit');
  child.kill();
  await exited;
}

export async function listen(server){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return server.address().port;
}
