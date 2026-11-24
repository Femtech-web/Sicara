import {createServer} from 'node:http';
import {pairingGate,localAppOrigin} from '../custody/pairing';
import {parseUserOnboarding,type UserOnboarding} from '../model/onboarding';
/** No wallet paths, signing RPCs, seeds, keys or existing loan runner access. */
export function companionServer(origin:string,keyState:()=>Promise<'not-created'|'locked'|'recovery-only'>=async()=> 'not-created',onboarding?:()=>Promise<UserOnboarding>){
 localAppOrigin(origin);const gate=pairingGate(origin);
 const server=createServer(async(req,res)=>{
  const reply=(code:number,value:unknown)=>{res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));};
  if(!/^127\.0\.0\.1:\d+$/.test(req.headers.host??'')||req.headers.origin!==origin)return reply(403,{error:'Pinned browser origin required'});
  res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');
  if(req.method==='OPTIONS'){res.setHeader('Access-Control-Allow-Methods','GET,POST');res.setHeader('Access-Control-Allow-Headers','Authorization,Content-Type');return reply(204,null);}
  if(req.method==='POST'&&req.url==='/pair'){
   if(req.headers['content-type']!=='application/json')return reply(415,{error:'JSON required'});
   try{let body='';for await(const bytes of req){body+=String(bytes);if(Buffer.byteLength(body)>128)throw new Error();}
    const v=JSON.parse(body);if(!v||Array.isArray(v)||Object.keys(v).join(',')!=='code'||typeof v.code!=='string')throw new Error();
    return reply(200,gate.pair(v.code,origin));
   }catch{return reply(403,{error:'Pairing rejected. Check the local code or restart the companion.'});}
  }
  const token=(req.headers.authorization??'').replace(/^Bearer /,'');
  if(!gate.authorized(token,origin))return reply(403,{error:'Pair this browser first'});
  if(req.method==='GET'&&req.url==='/onboarding'){
   if(!onboarding)return reply(200,{available:false});
   try{return reply(200,{available:true,status:parseUserOnboarding(await onboarding())});}catch{return reply(503,{error:'Wallet setup needs local review. Preserve existing keys and loan journals.'});}
  }
  if(req.method==='GET'&&req.url==='/session'){
   try{const keys=await keyState();if(!['not-created','locked','recovery-only'].includes(keys))throw new Error();return reply(200,{version:2,paired:true,scope:'local-setup',network:'zcash-testnet',keys,walletReady:false,depositsEnabled:false,signingEnabled:false});}catch{return reply(503,{error:'Local key state unavailable'});}
  }
  if(req.method==='POST'&&req.url==='/disconnect'){gate.revoke();return reply(200,{disconnected:true});}
  return reply(404,{error:'No signing or funding operation is exposed'});
 });
 server.once('close',()=>gate.revoke());return {server,localCode:gate.localCode,expiresAt:gate.expiresAt};
}
