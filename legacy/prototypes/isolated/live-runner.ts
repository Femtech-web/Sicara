/** Local experimental CLI. No env loading, key printing, web API, or implicit broadcasts. */
import {spawn} from 'node:child_process';
import {resolve} from 'node:path';

const stages = ['audit-borrow-window','create', 'audit', 'audit-note', 'scan', 'prove-note', 'prepare-return', 'prepare-split', 'prepare-lock', 'prepare-unpledged-exit', 'broadcast-split', 'broadcast-unpledged-exit', 'freeze-lock', 'sign-settled-release', 'broadcast-settled-release', 'confirm-settled-release'] as const;
async function main() {
  const args=process.argv.slice(2).filter(arg=>arg!=='--trusted-test-source'&&arg!=='--send-isolated-test');
  const option=(name:string)=>{const i=args.indexOf(name);if(i<0)return undefined;const v=args[i+1];args.splice(i,2);return v;};
  const minimum=option('--minimum-zats'),context=option('--public-context');
  const [stage, session, scenario, ...extra] = args;
  if (!process.argv.includes('--trusted-test-source') || !stages.includes(stage as typeof stages[number]) || extra.length) throw new Error('Use create, audit SESSION, audit-note SESSION, scan SESSION SCENARIO, or prepare-return SESSION, with --trusted-test-source');
  if (stage === 'create' ? !!session || !!scenario : !session || !/^[a-f0-9]{32}$/.test(session)) throw new Error('Invalid session');
  if (stage === 'audit-borrow-window'||stage === 'confirm-settled-release'||stage === 'scan'||stage==='prove-note'||stage==='prepare-lock'||stage==='freeze-lock'||stage==='sign-settled-release'||stage==='prepare-unpledged-exit'||stage==='broadcast-unpledged-exit'||stage==='broadcast-settled-release' ? !['funding', 'release', 'default', 'recovery'].includes(scenario ?? '') : !!scenario) throw new Error('Invalid scenario');
  if(stage==='prove-note'?!minimum||!/^\d{1,16}$/.test(minimum)||!context||! /^[a-f0-9]{64}$/.test(context):minimum!==undefined||context!==undefined)throw new Error('Public proof minimum and context required only for prove-note');
  if((stage==='prepare-lock'||stage==='freeze-lock'||stage==='sign-settled-release'||stage==='prepare-unpledged-exit')&&scenario==='funding')throw new Error('A threshold collateral scenario is required');
  const sending=stage==='broadcast-split'||stage==='broadcast-unpledged-exit'||stage==='broadcast-settled-release';
  if(sending!==process.argv.includes('--send-isolated-test'))throw new Error('Explicit broadcast flag required only for isolated sends');
  if((stage==='confirm-settled-release'||stage==='broadcast-unpledged-exit'||stage==='broadcast-settled-release')&&scenario==='funding')throw new Error('A threshold scenario is required');
  const root = resolve(import.meta.dirname, '../../..');
  const binary = resolve(root, '.local/native-target/release/sicara-native');
  await new Promise<void>((accept, reject) => {
    const child = spawn(binary, ['--live-session', '--trusted-test-source',...(sending?['--send-isolated-test']:[])], {cwd: root, stdio:['pipe','pipe','pipe'], env:{PATH:process.env.PATH,RAYON_NUM_THREADS:'2'}});
    let output = ''; let failed = false;
    const stop = () => { failed = true; child.kill('SIGTERM'); };
    const timer = setTimeout(stop, 130_000);
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    let failureCategory='';
    child.stderr.on('data',chunk=>{
      const match=String(chunk).match(/Native failure category: ([a-z-]{1,70})/);
      if(match)failureCategory=match[1];
    }); // Only a static native category may leave the private process.

    child.stdout.on('data', chunk => {output += chunk.toString(); if(output.length > 20_000) stop();});
    child.stdin.on('error', stop);
    child.once('error', () => {failed = true;});
    child.once('close', code => {
      clearTimeout(timer); process.removeListener('SIGINT',stop); process.removeListener('SIGTERM',stop);
      if(code !== 0 || failed) {reject(new Error(`Native stage failed${failureCategory?` (${failureCategory})`:''}; preserve the session and inspect local state. No automatic retry.`)); return;}
      try {
        const report = JSON.parse(output);
        if(report.broadcastEnabled !== sending || /fvk|spendingKey|keyPackage|rawTransaction/i.test(output)) throw new Error('Unsafe stage output');
        console.log(JSON.stringify(report, null, 2)); accept();
      } catch {reject(new Error('Invalid native public report'));}
    });
    child.stdin.end(JSON.stringify({action:stage,...(session?{session}:{}),...(scenario?{scenario}:{}),...(stage==='prove-note'?{minimum,context}:{})}));
  });
}
void main().catch(error => {console.error(error instanceof Error ? error.message : 'Live stage failed'); process.exitCode=1;});
