import type {Server} from 'node:http';
/** Loopback only: every Sicara service listens on 127.0.0.1 and is reached through a tunnel. */
export async function listen(server:Server,port=0){await new Promise<void>((ok,no)=>{server.once('error',no);server.listen(port,'127.0.0.1',()=>{server.removeListener('error',no);ok();});});const a=server.address();if(!a||typeof a==='string')throw new Error('Missing local listener');return `http://127.0.0.1:${a.port}`;}
export async function close(server:Server){server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}
