/** Trusted one-host test enrollment, separate from runtime signing processes. */
import {resolve} from 'node:path';
import {provisionLoan} from '../../packages/signing/provision-loan';
async function main(){const [session,scenario,name,purpose,...extra]=process.argv.slice(2);if(!['default','return'].includes(purpose??'')||extra.length)throw new Error('Invalid enrollment');const r=await provisionLoan(resolve(import.meta.dirname,'../..'),session,scenario,name,purpose as 'default'|'return');console.log(JSON.stringify({job:r.job,publicDepositsEnabled:false,trustedSetup:'same-host-only'}));}
void main().catch(()=>{console.error('Trusted test enrollment stopped. Preserve original role files.');process.exitCode=1;});
