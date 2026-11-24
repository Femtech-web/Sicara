/** Real blocks from the second operator, with a false answer injected: a signer must refuse
 * without creating anything. Read-only. Prints which refusals held. */
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {AnchorConflict,verifyAnchorEvidence,verifyNoteWithSecondOperator} from '../../packages/verification/anchor-evidence';
const root=resolve(import.meta.dirname,'../..'),binary=join(root,'.local/native-target/release/sicara-native');
async function main(){
 const live=join(root,'.local/isolated-live',process.argv[2]),read=async(f:string)=>JSON.parse(await readFile(join(live,f),'utf8'));
 const e=await read('public/default-anchor-evidence.json'),frozen=await read('public/default-frozen-default.json'),signal=AbortSignal.timeout(170_000);
 // A later scan moves on, so the hash comes from the record pinned to this root.
 if(frozen.anchorHeight!==e.height||frozen.root!==e.root)throw new Error('Evidence and frozen default differ');
 const q={binary,height:e.height,blockHash:frozen.anchorHash,root:e.root,evidenceHeight:e.evidenceHeight},flip=(v:string)=>(v[0]==='a'?'b':'a')+v.slice(1);
 const refused=async(work:Promise<unknown>)=>{try{await work;return false;}catch(error){return error instanceof AnchorConflict;}};
 const checks=[{name:'the true root passes',passed:await verifyAnchorEvidence(q,signal).then(()=>true,()=>false)}];
 checks.push({name:'a different block hash is refused',passed:await refused(verifyAnchorEvidence({...q,blockHash:flip(q.blockHash)},signal))});
 checks.push({name:'a root no mined spend used is refused',passed:await refused(verifyAnchorEvidence({...q,root:flip(q.root)},signal))});
 checks.push({name:'a note range ending on another hash is refused',passed:await refused(verifyNoteWithSecondOperator({binary,fromHeight:e.height-1,toHeight:e.height,toHash:flip(q.blockHash),nullifier:'00'.repeat(32)},signal))});
 console.log(JSON.stringify(checks));
}
void main().catch(e=>{console.error(e instanceof Error?e.message:'drill stopped');process.exitCode=1;});
