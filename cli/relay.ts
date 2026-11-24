/** Enrollment mailbox for separate machines. Reach it through SSH or put HTTPS in front of it. */
import {randomBytes} from 'node:crypto';
import {relayServer,newRelayToken,encodeInvite} from '../packages/custody/enrollment-relay';
import {listen,close} from '../packages/shared/http';
async function main(){
 const [portArg='43300',urlArg,...extra]=process.argv.slice(2),port=Number(portArg);if(extra.length||!Number.isSafeInteger(port)||port<1024||port>65535)throw new Error('Use private:relay [PORT] [PUBLIC_URL]');
 const token=newRelayToken(),relay=relayServer(token);await listen(relay.server,port);
 console.log(`Send this invite to all three participants:\n\n${encodeInvite({url:urlArg??`http://127.0.0.1:${port}`,token,loan:randomBytes(16).toString('hex')})}\n\nIt grants mailbox access only, never key or spending access. Press Ctrl+C when everyone has finished.`);
 await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});await close(relay.server);
}
void main().catch(e=>{console.error(e instanceof Error?e.message:'Relay stopped');process.exitCode=1;});
