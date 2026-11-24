/** A participant joins a loan's key setup from their own machine. Never loads an env file. */
import {join,resolve} from 'node:path';
import {openVault} from '../packages/custody/companion-vault';
import {roles,type Role} from '../packages/custody/enrollment';
import {decodeInvite,relayClient} from '../packages/custody/enrollment-relay';
import {joinEnrollment} from '../packages/participant/enrollment-join';
import {standardMinimumZats} from '../packages/loan/enrolled-test-setup';
import {hiddenPassword,confirmLocal} from '../packages/shared/local-prompt';
const root=resolve(import.meta.dirname,'..'),binary=join(root,'.local/native-target/release/sicara-native');
async function main(){
 const [profile,role,code,...extra]=process.argv.slice(2);
 if(extra.length||!/^[a-z0-9-]{1,48}$/.test(profile??'')||!roles.includes(role as Role)||!code)throw new Error('Use private:join PROFILE client|cosigner|lender INVITE');
 const invite=decodeInvite(code),vault=join(root,'.local/companion',profile),password=await hiddenPassword(`Unlock your ${role} vault locally: `);
 let identity:Awaited<ReturnType<typeof openVault>>;try{identity=await openVault(vault,password);}finally{password.fill(0);}
 try{
  const done=await joinEnrollment({vault,binary,identity,role:role as Role,loan:invite.loan,relay:relayClient(invite),minimumZats:standardMinimumZats,status:m=>console.log(m),
   confirmRoster:async code=>{console.log(`\nCompare this code with the other two people over a call or another channel you trust:\n\n  ${code}\n`);await confirmLocal('Type SAME only if all three of you see this exact code: ','SAME');}});
  console.log(`\nKeys created for loan ${invite.loan}. Your shares never left this machine.\nForward these ports from your peers (ssh -L PORT:127.0.0.1:PORT PEER):`);
  for(const t of done.tunnels)console.log(`  ${t.port}  ${t.peer}`);
  console.log(`\nThen start your service:\n  pnpm private:participant ${profile} ${join(vault,'loans',invite.loan,'participant.json')}${role==='client'?`\n\nAnd your loan:\n  pnpm private:run start ${profile}`:''}\nPublic deposits remain disabled.`);
 }finally{identity.destroy();}
}
void main().catch(e=>{console.error(e instanceof Error&&e.message.length<200?e.message:'Join stopped. Keep your vault and retry with the same invite.');process.exitCode=1;});
