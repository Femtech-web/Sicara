/** A managed process group closes even if its launcher unexpectedly disappears. */
import {spawn} from 'node:child_process';
const [command,...args]=process.argv.slice(2);
if(!command||!process.send)process.exit(1);
const child=spawn(command,args,{stdio:'inherit',env:process.env});
let stopping=false,done=false,term,force;
function stop(){
 if(stopping||done)return;stopping=true;
 child.kill('SIGINT');
 term=setTimeout(()=>{if(!done){child.kill('SIGTERM');}},8000);
 force=setTimeout(()=>{if(!done){try{process.kill(-process.pid,'SIGKILL');}catch{process.exit(1);}}},13000);
}
process.on('disconnect',stop);
process.on('SIGINT',stop);
process.on('SIGTERM',stop);
child.once('error',()=>{done=true;clearTimeout(term);clearTimeout(force);process.exit(1);});
child.once('close',(code,signal)=>{done=true;clearTimeout(term);clearTimeout(force);process.exit(stopping?0:signal?1:code??1);});
