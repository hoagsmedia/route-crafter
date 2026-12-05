import http from 'node:http';
import {Readable} from 'node:stream';
// Isolated test processes can exercise the actual request handler without binding a listener.
export async function openPlanner(){
  const socket=process.env.SOCKET_PATH?{}:{remoteAddress:'127.0.0.1'};
  let handler;
  const listen=http.Server.prototype.listen;
  try {
    http.Server.prototype.listen=function(){handler=this.listeners('request')[0];return this;};
    await import('../../server.mjs');
  } finally {http.Server.prototype.listen=listen;}
  return async function request(url,data,extra={},method=data?'POST':'GET'){
    const req=Object.assign(data instanceof Readable?data:Readable.from(data?[Buffer.from(JSON.stringify(data))]:[]),{url,method,headers:{host:'localhost',...extra},socket});
    const res={req,once(){},off(){},setHeader(){},writeHead(status,headers){Object.assign(this,{status,headers});},end(bytes){this.bytes=Buffer.from(bytes||'');}};
    await handler(req,res);return res;
  }
}
