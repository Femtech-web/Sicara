/** Read-only: prints which checks still stand between this setup and new-user deposits. */
import {execFile} from 'node:child_process';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {liveReadinessDeps,readinessReport} from '../packages/loan/readiness';
const root=resolve(import.meta.dirname,'..'),binary=join(root,'.local/native-target/release/sicara-native');
async function main(){
 const rpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL;if(!rpc)throw new Error('Set SICARA_SEPOLIA_RPC_URL first');
 const zecRocks=async(height:number)=>{const {stdout}=await promisify(execFile)(binary,['--block-hash',String(height)],{timeout:30_000});return String(JSON.parse(stdout).hash);};
 const {ready,gates}=await readinessReport(root,liveReadinessDeps(rpc,zecRocks));
 // --json prints a snapshot for docs/results; the gates hold no secrets.
 if(process.argv.includes('--json')){console.log(JSON.stringify({checkedAt:Math.floor(Date.now()/1000),ready,gates},null,1));if(!ready)process.exitCode=1;return;}
 for(const g of gates)console.log(`${g.passed?'PASS':'WAIT'}  ${g.id}: ${g.detail}`);
 console.log(ready?'\nAll checks pass. Deposits still need SICARA_ENABLE_PUBLIC_INTAKE=true. This is testnet readiness, not an audit.':'\nNew-user deposits stay closed.');
 if(!ready)process.exitCode=1;
}
void main().catch(e=>{console.error(e instanceof Error?e.message:'Readiness check stopped');process.exitCode=2;});
