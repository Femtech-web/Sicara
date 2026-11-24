import {access,mkdir,readdir,realpath,rename,copyFile,open} from 'node:fs/promises';
import {join} from 'node:path';
async function present(path:string){try{await access(path);return true;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}}
/** Only unsigned preparations can be archived. Never erase nonce or loan decisions. */
export async function assertUnsignedPreparation(source:string,home:string){
 for(const file of ['public/default-frozen-default.json','client/default-signed-default.json','client/default-settled-release.json','public/default-loan-binding.json'])if(await present(join(source,file)))throw new Error('Loan already committed; cannot restart preparation');
 for(const role of ['client','cosigner','lender']){
  for(const dir of ['admissions','rounds','loan-decisions','decisions'])if(await present(join(home,role,dir))&&(await readdir(join(home,role,dir))).length)throw new Error('Signing activity prevents preparation replacement');
  if(await present(join(home,role)))for(const file of await readdir(join(home,role)))if(file.startsWith('finished-'))throw new Error('Signed packet prevents replacement');
 }
}
const preparationFiles=[['public','default-market.json'],['public','default-sepolia.json'],['public','default-draft-observation.json'],['client','default-market-packets'],['client','default-evm-packets'],['client','default-default-draft.json'],['client','default-release-draft.json'],['public','default-release-proposal.json'],['cosigner','default-release-proposal.json'],['lender','default-release-proposal.json'],['lender','evm-test-wallet.json']];
/** A sealed loan's signing state lives with each participant, so only its unsigned files move. */
export async function archiveEnrolledPreparation(source:string,exchange:string,archive:string){
 for(const file of ['public/default-frozen-default.json','client/default-signed-default.json','client/default-settled-release.json','public/default-loan-binding.json'])if(await present(join(source,file)))throw new Error('Loan already committed; cannot restart preparation');
 // A decision can go only while this signer has made no share: without one no signature can
 // exist, and its unused nonce moves with it so it is never used again.
 const signing=join(await realpath(source),'..','signing');
 if(await present(join(signing,'decisions'))&&(await readdir(join(signing,'decisions'))).length)throw new Error('Signing activity prevents preparation replacement');
 if(await present(signing)&&(await readdir(signing)).some(file=>file.startsWith('finished-')))throw new Error('Signing activity prevents preparation replacement');
 if(await present(join(signing,'rounds')))for(const job of await readdir(join(signing,'rounds')))for(const partner of await readdir(join(signing,'rounds',job)))if((await readdir(join(signing,'rounds',job,partner))).some(file=>!['intent.json','nonce.json'].includes(file)))throw new Error('Signing activity prevents preparation replacement');
 await mkdir(archive,{recursive:true,mode:0o700});
 for(const dir of ['rounds','loan-decisions'])if(await present(join(signing,dir)))await rename(join(signing,dir),join(archive,`signing-${dir}`));
 for(const [role,file] of preparationFiles){const path=join(source,role,file);if(await present(path))await rename(path,join(archive,`${role}-${file}`));}
 if(await present(join(exchange,'default.json')))await rename(join(exchange,'default.json'),join(archive,'exchange-default.json'));
 if(await present(signing))for(const file of await readdir(signing))if(file.startsWith('market-'))await rename(join(signing,file),join(archive,`signing-${file}`));
}
export async function archiveUnsignedPreparation(source:string,home:string,archive:string){
 await assertUnsignedPreparation(source,home);
 await mkdir(archive,{recursive:false,mode:0o700});
 const f=await open(join(archive,'intent.json'),'wx',0o600);try{await f.writeFile(JSON.stringify({kind:'unsigned-unmatched-preparation',source,home}));await f.sync();}finally{await f.close();}
 await rename(home,join(archive,'roles'));
 for(const role of ['cosigner','lender']){await mkdir(join(home,role),{recursive:true,mode:0o700});await copyFile(join(archive,'roles',role,'http-token'),join(home,role,'http-token'));}
 for(const [role,file] of [['public','default-market.json'],['public','default-sepolia.json'],['public','default-draft-observation.json'],['client','default-market-packets'],['client','default-evm-packets'],['client','default-default-draft.json'],['client','default-release-draft.json'],['cosigner','default-release-proposal.json'],['lender','default-release-proposal.json'],['lender','evm-test-wallet.json']]){
  const path=join(source,role,file);if(await present(path))await rename(path,join(archive,`${role}-${file}`));
 }
}
