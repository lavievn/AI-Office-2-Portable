import { localViewerToken } from '../src/viewerLocal.ts';
import { config } from 'dotenv';
import { resolve, dirname } from 'node:path';
import { writeFile, open, rm, readFile } from 'node:fs/promises';
import { sanitizeSnapshot } from '../src/liveViewer.ts';
import { publishViewer } from '../src/liveViewerSync.ts';
// Load credentials only into memory. Never log HTTP bodies or environment values.
const envFile = resolve(process.env.VIEWER_ENV_FILE || process.argv[2] || '.env');
config({path:envFile, quiet:true});
if(!process.env.LIVE_VIEWER_GIT_REMOTE || process.env.LIVE_VIEWER_GIT_REMOTE !== process.env.LIVE_VIEWER_EXPECTED_REMOTE) throw Error('Set LIVE_VIEWER_GIT_REMOTE and the matching LIVE_VIEWER_EXPECTED_REMOTE');
const base = 'http://127.0.0.1:4800';
const lock = resolve(dirname(envFile), '.viewer-daemon.lock');
let owned = false;
try {
  try { const pid = Number(await readFile(lock,'utf8')); try { process.kill(pid,0); throw Error('Daemon already running'); } catch(e:any) { if(e.code !== 'ESRCH') throw e; } await rm(lock); } catch(e:any) { if(e.code !== 'ENOENT') throw e; }
  const handle = await open(lock, 'wx'); owned = true; await handle.writeFile(String(process.pid)); await handle.close();
  const token = await localViewerToken();
  const get = async (path:string) => { const r = await fetch(base + '/api' + path, {headers:{'x-office-token':token!},signal:AbortSignal.timeout(12000)}); if(!r.ok) throw Error('Local snapshot unavailable'); return r.json(); };
  let previous = '';
  const cleanup = async () => { if(owned) { owned=false; await rm(lock,{force:true}); } };
  for(const signal of ['SIGTERM','SIGINT'] as const) process.on(signal,()=>{ void cleanup().finally(()=>process.exit(0)); });
  console.log(`Viewer daemon started PID ${process.pid}; interval 15s`);
  while(true) {
    const tickStarted = Date.now();
    try {
      const health:any = await (await fetch(base+'/health',{signal:AbortSignal.timeout(5000)})).json();
      if(health.viewerSyncActive === true) { console.log('Backend viewer sync active; daemon exiting'); break; }
      const snapshot:any = await get('/state');
      snapshot.usage = await get('/usage?range=today');
      snapshot.agentMessages = {};
      for(const a of snapshot.agents.slice(0,40)) snapshot.agentMessages[a.id] = await get(`/agents/${encodeURIComponent(a.id)}/events?limit=10`);
      const payload = sanitizeSnapshot(snapshot);
      const signature = JSON.stringify({...payload, updatedAt:null, activeTasks:payload.activeTasks.map((t:any)=>({...t,durationSec:0}))});
      if(signature !== previous) {
        await publishViewer(payload,process.env,undefined,true); previous=signature;
        console.log(`Published sanitized live-status at ${payload.updatedAt}`);
      }
    } catch { console.error('Viewer sync failed; retrying (private details suppressed)'); }
    await new Promise(r=>setTimeout(r,Math.max(0,15000-(Date.now()-tickStarted))));
  }
  await cleanup();
} catch { console.error('Viewer daemon could not start (private details suppressed)'); process.exitCode=1; }
finally { if(owned) await rm(lock,{force:true}); }
