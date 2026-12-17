import test from 'node:test';
import assert from 'node:assert/strict';
import {appleVerifier,appSiteAssociation} from '../lib/apple-auth.mjs';
import {appleKeys,hashed} from './support/apple.mjs';

const nonce='n'.repeat(32);
function setup(keys,served=()=>keys.jwks()){
  const calls=[];
  const verify=appleVerifier({fetchKeys:async (url,options)=>{calls.push({url,options});return Response.json(served(calls.length));}});
  return {verify,calls};
}

test('a token signed by Apple for this app with the hashed nonce verifies once',async()=>{
  const keys=appleKeys('k1'),{verify,calls}=setup(keys);
  const token=keys.token({nonce:hashed(nonce),email:'Hiker@Privaterelay.appleid.com',email_verified:'true'});
  assert.deepEqual(await verify(token,nonce),{sub:'001234.abcdef.0001',email:'hiker@privaterelay.appleid.com'});
  assert.equal(calls[0].url,'https://appleid.apple.com/auth/keys');
  assert.equal(calls[0].options.redirect,'error');assert.ok(calls[0].options.signal);
  assert.equal(await verify(token,nonce),null,'the same nonce cannot be replayed');
  const unverified=keys.token({nonce:hashed('m'.repeat(32)),email:'x@example.com',email_verified:false});
  assert.deepEqual(await verify(unverified,'m'.repeat(32)),{sub:'001234.abcdef.0001',email:undefined});
  assert.equal(calls.length,1,'keys are cached');
});

test('forged, expired, wrong-audience, wrong-issuer and wrong-nonce tokens are rejected',async t=>{
  const keys=appleKeys('k1','evil'),{verify}=setup(keys,()=>keys.jwks('k1'));
  let n=0;const fresh=()=>'nonce-'+String(++n).padStart(16,'0');
  const cases=[
    ['forged signature',v=>keys.token({nonce:hashed(v)},{signer:'evil'})],
    ['expired',v=>keys.token({nonce:hashed(v),exp:Math.floor(Date.now()/1000)-1})],
    ['issued in the future',v=>keys.token({nonce:hashed(v),iat:Math.floor(Date.now()/1000)+3600})],
    ['wrong audience',v=>keys.token({nonce:hashed(v),aud:'com.example.other'})],
    ['several audiences',v=>keys.token({nonce:hashed(v),aud:['com.example.routecrafter','com.example.other']})],
    ['wrong issuer',v=>keys.token({nonce:hashed(v),iss:'https://accounts.google.com'})],
    ['wrong nonce',v=>keys.token({nonce:hashed('another-nonce-value')})],
    ['raw nonce instead of its hash',v=>keys.token({nonce:v})],
    ['missing sub',v=>keys.token({nonce:hashed(v),sub:''})],
    ['HS256',v=>keys.token({nonce:hashed(v)},{alg:'HS256'})],
    ['alg none',v=>keys.token({nonce:hashed(v)},{alg:'none'}).split('.').slice(0,2).join('.')+'.'],
  ];
  for(const [name,make] of cases){const v=fresh();assert.equal(await verify(make(v),v),null,name);}
  for(const value of [undefined,'','a.b','a.b.c.d','x'.repeat(9000)])assert.equal(await verify(value,fresh()),null);
  const v=fresh();
  assert.equal(await verify(keys.token({nonce:hashed(v)}),'short'),null,'a short nonce is refused');
  t.diagnostic('every case was rejected');
});

test('an unknown key id refetches Apple keys, at most once a minute, and keys expire after a day',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const keys=appleKeys('old','new'),{verify,calls}=setup(keys,count=>count===1?keys.jwks('old'):keys.jwks('old','new'));
  assert.ok(await verify(keys.token({nonce:hashed('a'.repeat(16))},{kid:'old'}),'a'.repeat(16)));
  // A token's iat/exp follow the mocked clock.
  assert.equal(await verify(keys.token({nonce:hashed('b'.repeat(16))},{kid:'new'}),'b'.repeat(16)),null,'refetch waits a minute');
  assert.equal(calls.length,1);
  t.mock.timers.tick(61000);
  assert.ok(await verify(keys.token({nonce:hashed('c'.repeat(16))},{kid:'new'}),'c'.repeat(16)));
  assert.equal(calls.length,2);
  assert.ok(await verify(keys.token({nonce:hashed('d'.repeat(16))},{kid:'new'}),'d'.repeat(16)));
  assert.equal(calls.length,2);
  t.mock.timers.tick(24*3600000+1);
  assert.ok(await verify(keys.token({nonce:hashed('e'.repeat(16))},{kid:'old'}),'e'.repeat(16)));
  assert.equal(calls.length,3);
});

test('an unreachable key endpoint fails closed',async()=>{
  const keys=appleKeys('k1');
  const down=appleVerifier({fetchKeys:async()=>{throw Error('timeout');}});
  assert.equal(await down(keys.token({nonce:hashed(nonce)}),nonce),null);
  const failing=appleVerifier({fetchKeys:async()=>new Response('no',{status:503})});
  assert.equal(await failing(keys.token({nonce:hashed(nonce)}),nonce),null);
});

test('the app site association opens only invite links in this app',()=>{
  assert.deepEqual(JSON.parse(appSiteAssociation),{applinks:{details:[{appIDs:['YOURTEAMID.com.example.routecrafter'],components:[{'/':'/invite/*'}]}]}});
});
