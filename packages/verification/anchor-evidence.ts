/** Checks a Zcash root without trusting any server's word for it.
 * Consensus rejects a spend-enabled Ironwood transaction unless its anchor was a real tree
 * root, so a root used by a mined transaction is real. zec.rocks supplies the root; Tatum
 * supplies the blocks, whose hash, merkle root and parent links are recomputed locally; and
 * both blocks must sit on the header chain whose proof of work Seam's relay checked.
 * Faking a root therefore needs a forged proof-of-work chain, not just two operators lying.
 * Read-only: no keys or sends.
 */
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {createPublicClient,http} from 'viem';
import {baseSepolia} from 'viem/chains';
import {VerificationUnavailable} from './chain-verification';
import {seamRelayAbi,seamRelayAddress,swapByteOrder,zcashTestnetNetworkId} from '../model/seam';
const gateway='https://zcash-testnet.gateway.tatum.io';
export const secondOperator='tatum';
export type BlockEvidence={hash:string;previous:string;merkleVerified:boolean;ironwoodSpendAnchors:string[];ironwoodCommitments?:string[];ironwoodNullifiers?:string[]};
export type AnchorEvidence={height:number;root:string;evidenceHeight:number;evidenceBlock:string};
export type AnchorRequest={binary:string;height:number;blockHash:string;root:string;maxBlocks?:number};
export type EvidenceDeps={rpc:(method:string,params:unknown[],signal:AbortSignal)=>Promise<unknown>;inspect:(binary:string,raw:string,signal:AbortSignal)=>Promise<BlockEvidence>};
/** A chain of Zcash headers whose proof of work was checked by someone other than the data operators. */
export type PowRelay={tip:(signal:AbortSignal)=>Promise<number>;hashAt:(height:number,signal:AbortSignal)=>Promise<string|null>};
export type AnchorDeps=EvidenceDeps&{relay:PowRelay};
export class AnchorConflict extends Error{constructor(message:string){super(message);this.name='AnchorConflict';}}
const wait=(ms:number,signal:AbortSignal)=>new Promise<void>(done=>{const t=setTimeout(done,ms);signal.addEventListener('abort',()=>{clearTimeout(t);done();},{once:true});});
export async function tatumRpc(method:string,params:unknown[],signal:AbortSignal){
 const key=process.env.SICARA_TATUM_API_KEY;
 for(let attempt=0;attempt<8&&!signal.aborted;attempt++){
  try{
   const r=await fetch(gateway,{method:'POST',headers:{'content-type':'application/json',...(key?{'x-api-key':key}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.any([signal,AbortSignal.timeout(30_000)])});
   const v=await r.json() as {result?:unknown;error?:unknown;statusCode?:number};
   // Only for gettxout is null an answer: the output is spent or was never created.
   if(method==='gettxout'&&r.ok&&v.result===null&&!v.error)return null;
   if(r.status!==429&&v.statusCode!==429&&v.result!==undefined&&v.result!==null)return v.result;
   if(r.status!==429&&v.statusCode!==429)throw new VerificationUnavailable();
  }catch(e){if(signal.aborted)break;if(e instanceof VerificationUnavailable)throw e;}
  // A key allows three requests a second, keyless access five a minute.
  await wait(key?1_000:15_000,signal);
 }
 throw new VerificationUnavailable();
}
export function seamRelay(rpc=process.env.SICARA_ZCASH_RELAY_RPC??'https://sepolia.base.org'):PowRelay{
 const c=createPublicClient({chain:baseSepolia,transport:http(rpc,{timeout:15_000,retryCount:1})});let checked=false;
 const read=async<T>(work:()=>Promise<T>)=>{try{if(!checked){if(await c.readContract({address:seamRelayAddress,abi:seamRelayAbi,functionName:'networkId'})!==zcashTestnetNetworkId)throw new AnchorConflict('The relay follows another Zcash network');checked=true;}return await work();}catch(e){if(e instanceof AnchorConflict)throw e;throw new VerificationUnavailable();}};
 return {
  tip:()=>read(async()=>Number((await c.readContract({address:seamRelayAddress,abi:seamRelayAbi,functionName:'bestChainTip'}))[1])),
  hashAt:height=>read(async()=>{const h=await c.readContract({address:seamRelayAddress,abi:seamRelayAbi,functionName:'bestBlockHashAt',args:[BigInt(height)]});return /^0x0+$/.test(h)?null:swapByteOrder(h);}),
 };
}
/** Both blocks must be on the best chain whose proof of work the relay checked, a few blocks deep.
 * A relay that is behind means wait; a different block at that height means stop. */
async function onProvenChain(relay:PowRelay,blocks:[number,string][],deepest:number,signal:AbortSignal){
 if(await relay.tip(signal)-deepest<3)throw new VerificationUnavailable();
 for(const [height,hash] of blocks){
  const proven=await relay.hashAt(height,signal);
  if(proven===null)throw new VerificationUnavailable();
  if(proven!==hash)throw new AnchorConflict('Zcash proof of work does not support this block');
 }
}
const defaultDeps=():AnchorDeps=>({rpc:tatumRpc,inspect:inspectBlock,relay:seamRelay()});
export function inspectBlock(binary:string,raw:string,signal:AbortSignal){
 return new Promise<BlockEvidence>((resolve,reject)=>{
  const child=spawn(binary,['--block-evidence'],{env:{NODE_ENV:'development'},stdio:['pipe','pipe','ignore'],signal,timeout:30_000});
  let out='';child.stdout.setEncoding('utf8').on('data',d=>{out+=d;if(out.length>2_000_000)child.kill();});
  child.on('error',()=>reject(new VerificationUnavailable()));
  // Killed by the timeout on a busy machine says nothing about the block, so it is not a conflict.
  child.on('close',(code,killed)=>{if(killed||code===null)return reject(new VerificationUnavailable());try{if(code!==0)throw new Error();resolve(JSON.parse(out));}catch{reject(new AnchorConflict('Block data could not be verified'));}});
  child.stdin.on('error',()=>reject(new VerificationUnavailable()));child.stdin.end(raw);
 });
}
/** Each signing service repeats this itself. The hint only says where to look: a false
 * height fails because that block's transactions do not contain the root. */
export async function verifyAnchorEvidence(q:AnchorRequest&{evidenceHeight:number},signal:AbortSignal,deps:AnchorDeps=defaultDeps()){
 if(!Number.isSafeInteger(q.evidenceHeight)||q.evidenceHeight<=q.height)throw new AnchorConflict('Invalid evidence height');
 if((await deps.rpc('getblockhash',[q.height],signal))!==q.blockHash)throw new AnchorConflict('Operators disagree about this Zcash block');
 const {blocks:tip}=await deps.rpc('getblockchaininfo',[],signal) as {blocks:number};
 if(!Number.isSafeInteger(tip))throw new VerificationUnavailable();
 if(tip-q.evidenceHeight<3)throw new VerificationUnavailable();
 const raw=await deps.rpc('getblock',[String(q.evidenceHeight),0],signal);if(typeof raw!=='string')throw new VerificationUnavailable();
 const block=await deps.inspect(q.binary,raw,signal);
 if(!block.merkleVerified||!block.ironwoodSpendAnchors.includes(q.root)||(await deps.rpc('getblockhash',[q.evidenceHeight],signal))!==block.hash)throw new AnchorConflict('Evidence block does not confirm this root');
 await onProvenChain(deps.relay,[[q.height,q.blockHash],[q.evidenceHeight,block.hash]],q.evidenceHeight,signal);
}
export type NoteCheck={binary:string;fromHeight:number;toHeight:number;toHash:string;nullifier:string;cmx?:string;noteHeight?:number};
const cleanThrough=new Map<string,{height:number;hash:string;cmx?:string}>();
// Saved beside the signer's vault, so a restart resumes a long check instead of redoing it.
const progressFile=(nullifier:string)=>join(process.cwd(),'.local/companion/note-checks',`${createHash('sha256').update(nullifier).digest('hex')}.json`);
async function loadProgress(nullifier:string){try{cleanThrough.set(nullifier,JSON.parse(await readFile(progressFile(nullifier),'utf8')));}catch{/* Nothing saved yet. */}}
async function saveProgress(nullifier:string){try{await mkdir(dirname(progressFile(nullifier)),{recursive:true,mode:0o700});await writeFile(progressFile(nullifier),JSON.stringify(cleanThrough.get(nullifier)),{mode:0o600});}catch{/* Only costs a re-check. */}}
/** The second operator's own blocks must show a scanned note exists and that nobody spent it.
 * One server can then neither invent a note nor hide a spend. Checked ranges are not re-fetched. */
export async function verifyNoteWithSecondOperator(q:NoteCheck,signal:AbortSignal,deps:EvidenceDeps={rpc:tatumRpc,inspect:inspectBlock}){
 if(!Number.isSafeInteger(q.fromHeight)||!Number.isSafeInteger(q.toHeight)||q.fromHeight>q.toHeight||q.toHeight-q.fromHeight>20_000)throw new AnchorConflict('Invalid note range');
 const saved=deps.rpc===tatumRpc;if(saved&&!cleanThrough.has(q.nullifier))await loadProgress(q.nullifier);
 const done=cleanThrough.get(q.nullifier),reuse=done&&(q.cmx===undefined||done.cmx===q.cmx)&&done.height>=q.fromHeight&&done.height<=q.toHeight;
 let start=q.fromHeight,previous:string|null=null,foundNote=q.cmx===undefined||reuse===true;
 if(reuse){start=done.height+1;previous=done.hash;}
 for(let height=start;height<=q.toHeight;height++){
  const raw=await deps.rpc('getblock',[String(height),0],signal);if(typeof raw!=='string')throw new VerificationUnavailable();
  const block=await deps.inspect(q.binary,raw,signal);
  if(!block.merkleVerified||previous!==null&&block.previous!==previous)throw new AnchorConflict('Block data does not link to the confirmed chain');
  previous=block.hash;
  if(block.ironwoodNullifiers?.includes(q.nullifier))throw new AnchorConflict('The second operator shows this note as spent');
  if(height===q.noteHeight&&block.ironwoodCommitments?.includes(q.cmx??''))foundNote=true;
  // Kept block by block, so a long range survives timeouts and retries.
  if(foundNote){cleanThrough.set(q.nullifier,{height,hash:block.hash,cmx:q.cmx??done?.cmx});if(saved&&(height%20===0||height===q.toHeight))await saveProgress(q.nullifier);}
 }
 if(!foundNote)throw new AnchorConflict('The second operator does not show this note');
 if(previous!==null&&previous!==q.toHash)throw new AnchorConflict('Operators disagree about this Zcash block');
}
const running=new Map<string,Promise<void>>();
/** A long range outlives one signing request: it keeps going in the background and each
 * request waits a bounded time, so a slow check reads as "try again" rather than a stall. */
export async function awaitNoteCheck(q:NoteCheck,waitMs=80_000,deps?:EvidenceDeps){
 const key=`${q.nullifier}:${q.toHeight}`;let work=running.get(key);
 if(!work){work=verifyNoteWithSecondOperator(q,AbortSignal.timeout(3_600_000),deps).finally(()=>running.delete(key));running.set(key,work);work.catch(()=>{});}
 const wait=new Promise<'waiting'>(done=>{setTimeout(()=>done('waiting'),waitMs);});
 if(await Promise.race([work,wait])==='waiting')throw new VerificationUnavailable();
}
const heights=new Map<number,number>();
/** Newest block mined before a moment, memoized because signers retry often. */
export async function heightBefore(seconds:number,top:number,signal:AbortSignal,deps:Pick<EvidenceDeps,'rpc'>={rpc:tatumRpc}){
 const known=heights.get(seconds);if(known!==undefined)return known;
 let low=1,high=top;
 while(low<high){
  const mid=Math.ceil((low+high)/2),hash=await deps.rpc('getblockhash',[mid],signal),{time}=await deps.rpc('getblockheader',[hash],signal) as {time:number};
  if(!Number.isSafeInteger(time))throw new VerificationUnavailable();
  if(time<seconds)low=mid;else high=mid-1;
 }
 heights.set(seconds,low);return low;
}
export type LenderInput={txid:string;index:number;script:string};
/** The lender's timelock input must still be unspent according to the second operator.
 * An outage stays VerificationUnavailable so the signer waits instead of reporting a conflict. */
export async function verifyLenderInput(u:LenderInput,signal:AbortSignal,deps:Pick<EvidenceDeps,'rpc'>={rpc:tatumRpc}){
 const coin=await deps.rpc('gettxout',[u.txid,u.index],signal);
 if(coin===null)throw new AnchorConflict('Second operator reports the lender input as spent or unknown');
 if((coin as {scriptPubKey?:{hex?:unknown}}).scriptPubKey?.hex!==u.script)throw new AnchorConflict('Lender input differs at the second operator');
}
/** Null: no proof yet, so retry or pick a newer root. AnchorConflict: operators disagree, so stop. */
export async function findAnchorEvidence(q:AnchorRequest,signal:AbortSignal,deps:AnchorDeps=defaultDeps()):Promise<AnchorEvidence|null>{
 if((await deps.rpc('getblockhash',[q.height],signal))!==q.blockHash)throw new AnchorConflict('Operators disagree about this Zcash block');
 const {blocks:tip}=await deps.rpc('getblockchaininfo',[],signal) as {blocks:number};
 if(!Number.isSafeInteger(tip))throw new VerificationUnavailable();
 let previous=q.blockHash;
 for(let height=q.height+1;height<=Math.min(q.height+(q.maxBlocks??12),tip);height++){
  const raw=await deps.rpc('getblock',[String(height),0],signal);if(typeof raw!=='string')throw new VerificationUnavailable();
  const block=await deps.inspect(q.binary,raw,signal);
  if(!block.merkleVerified||block.previous!==previous)throw new AnchorConflict('Block data does not link to the confirmed chain');
  previous=block.hash;
  if(block.ironwoodSpendAnchors.includes(q.root)){
   if(tip-height<3)return null;
   // A relay that is behind only means no proof yet.
   try{await onProvenChain(deps.relay,[[q.height,q.blockHash],[height,block.hash]],height,signal);}catch(e){if(e instanceof VerificationUnavailable)return null;throw e;}
   return {height:q.height,root:q.root,evidenceHeight:height,evidenceBlock:block.hash};
  }
 }
 return null;
}
