import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { ExternalWorkerLeases, MAX_WORKER_DURATION } from '../src/externalWorkerLeases.ts';
const scope={agentId:'nhang',projectId:'alpha',subject:'fixture',clientId:'fixture',taskIds:['ack','ack2']};
function schema(db:DatabaseSync) {
 db.exec(`PRAGMA busy_timeout=5000;
 CREATE TABLE projects(id TEXT PRIMARY KEY);
 CREATE TABLE agents(id TEXT PRIMARY KEY,project_id TEXT,provider TEXT);
 CREATE TABLE tasks(id TEXT PRIMARY KEY,agent_id TEXT,project_id TEXT,status TEXT,started_at INTEGER,resumes INTEGER DEFAULT 0,depends_on TEXT,result TEXT,error TEXT,finished_at INTEGER,created_at INTEGER DEFAULT 0,title TEXT DEFAULT 'ACK fixture');
 CREATE TABLE events(agent_id TEXT,task_id TEXT,ts INTEGER,kind TEXT,text TEXT,data TEXT);
 INSERT INTO projects VALUES('alpha'),('beta');
 INSERT INTO agents VALUES('nhang','alpha','external-worker'),('other','alpha','external-worker');
 INSERT INTO tasks(id,agent_id,project_id,status) VALUES('ack','nhang','alpha','queued'),('ack2','nhang','alpha','queued'),('w1','nhang','alpha','queued'),('other','other','alpha','queued');`);
}
function fixture() {const db=new DatabaseSync(':memory:');schema(db);let clock=1000;const store=new ExternalWorkerLeases(db,['nhang','other'],1,1000,()=>clock);return {db,store,tick:(ms:number)=>clock+=ms};}

test('duplicate notification is no execution grant; concurrent idempotency and ownership',()=>{
 const {db,store}=fixture();try {
 for(let i=0;i<20;i++) store.enqueue('ack');
 assert.equal(store.pending().length,1);
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='ack'").get()!.status,'queued');
 const a=store.claim(scope,'ack','claim-key');
 assert.deepEqual(store.claim(scope,'ack','claim-key'),a);
 assert.throws(()=>store.claim(scope,'ack','another-key'));
 assert.throws(()=>store.claim({...scope,subject:'other'},'ack','claim-key'));
 assert.equal(store.pending().length,0);
 } finally{db.close()}
});
test('wrong project, agent and ACK attempting W1 denied without side effects',()=>{
 const {db,store}=fixture();try {
 for(const [identity,id] of [[{...scope,projectId:'beta'},'ack'],[{...scope,agentId:'other'},'ack'],[scope,'w1']] as const) assert.throws(()=>store.claim(identity,id,'claim-key'));
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='w1'").get()!.status,'queued');
 assert.equal(db.prepare('SELECT count(*) n FROM external_worker_leases').get()!.n,0);
 }finally{db.close()}
});
test('one slot per agent, global resource limit, scheduler admission and dependencies',()=>{
 const {db,store}=fixture();try{
 store.claim(scope,'ack','claim-key');
 assert.throws(()=>store.claim(scope,'ack2','other-key'));
 assert.throws(()=>store.claim({...scope,agentId:'other',taskIds:['other']},'other','other-key'));
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='ack2'").get()!.status,'queued');
 }finally{db.close()}
 const f=fixture();try{
 const denied=new ExternalWorkerLeases(f.db,['nhang'],1,1000,()=>1000,()=>{throw Error('quota denied')});
 assert.throws(()=>denied.claim(scope,'ack','claim-key'));
 f.db.exec("UPDATE tasks SET depends_on='w1' WHERE id='ack'");
 assert.throws(()=>f.store.claim(scope,'ack','claim-key'));
 }finally{f.db.close()}
});
test('disconnect expiry fences heartbeat and late completion; retains capacity for reconciliation',()=>{
 const {db,store,tick}=fixture();try{
 const a=store.claim(scope,'ack','claim-key');tick(1001);store.expire();
 assert.throws(()=>store.heartbeat(scope,'ack',a.leaseId,a.fence));
 assert.throws(()=>store.complete(scope,'ack',a.leaseId,a.fence,'done','OK'));
 assert.throws(()=>store.claim(scope,'ack','new-key'));
 assert.throws(()=>store.claim({...scope,agentId:'other',taskIds:['other']},'other','other-key'));
 assert.equal(db.prepare("SELECT state FROM external_worker_leases WHERE task_id='ack'").get()!.state,'recovery');
 }finally{db.close()}
});
test('12 hour absolute limit with heartbeat; no deadline extension',()=>{
 const {db,tick}=fixture();let clock=1000;const store=new ExternalWorkerLeases(db,['nhang'],1,15*60*1000,()=>clock);try{
 const a=store.claim(scope,'ack','claim-key');
 for(let elapsed=300000;elapsed<MAX_WORKER_DURATION;elapsed+=300000) {clock+=300000;assert.equal(store.heartbeat(scope,'ack',a.leaseId,a.fence).deadline,a.deadline);}
 clock=a.deadline;assert.throws(()=>store.heartbeat(scope,'ack',a.leaseId,a.fence));
 assert.throws(()=>store.complete(scope,'ack',a.leaseId,a.fence,'done','OK'));
 }finally{db.close()}
});
test('completion repeated across keys is atomic, wrong fence denied, waiting notification survives lack of slot',()=>{
 const {db,store}=fixture();try{
 store.enqueue('ack2');store.delivered('ack2',false);assert.equal(store.pending().length,0);
 const a=store.claim(scope,'ack','claim-key');
 assert.throws(()=>store.complete(scope,'ack',a.leaseId,a.fence+1,'done','OK'));
 const result=store.complete(scope,'ack',a.leaseId,a.fence,'done','OK');
 assert.deepEqual(store.complete(scope,'ack',a.leaseId,a.fence,'done','OK'),result);
 assert.throws(()=>store.complete(scope,'ack',a.leaseId,a.fence,'done','different'));
 assert.equal(store.pending().length,1);store.claim(scope,'ack2','next-key');
 }finally{db.close()}
});
test('restart before/after claim preserves notifications, does not reexecute existing grants',()=>{
 const dir=mkdtempSync(join(tmpdir(),'lease-restart-')),path=join(dir,'db.sqlite');let db=new DatabaseSync(path);schema(db);
 try{
 let s=new ExternalWorkerLeases(db,['nhang']);s.enqueue('ack');const event=s.pending()[0].event_id;db.close();
 db=new DatabaseSync(path);s=new ExternalWorkerLeases(db,['nhang']);s.recover();assert.equal(s.pending()[0].event_id,event);
 const lease=s.claim(scope,'ack','claim-key');db.close();db=new DatabaseSync(path);s=new ExternalWorkerLeases(db,['nhang']);s.recover();
 assert.throws(()=>s.claim(scope,'ack','claim-key'));
 assert.throws(()=>s.complete(scope,'ack',lease.leaseId,lease.fence,'done','OK'));
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='ack'").get()!.status,'running');
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='w1'").get()!.status,'queued');
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
});
test('two processes racing on same task have exactly one winner',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'lease-race-')),path=join(dir,'db.sqlite');const db=new DatabaseSync(path);schema(db);new ExternalWorkerLeases(db,['nhang']);db.close();
 const module=resolve('src/externalWorkerLeases.ts');
 function claim(key:string) {return new Promise<string>((resolve,reject)=>{
  const code=`const {DatabaseSync}=require('node:sqlite'); import(${JSON.stringify(pathToFileURL(module).href)}).then(({ExternalWorkerLeases})=>{const d=new DatabaseSync(${JSON.stringify(path)});d.exec('PRAGMA busy_timeout=5000');try{new ExternalWorkerLeases(d,['nhang']).claim(${JSON.stringify(scope)},'ack',${JSON.stringify(key)});process.stdout.write('winner')}catch{process.stdout.write('loser')}finally{d.close()}}).catch(e=>{console.error(e);process.exit(1)})`;
  const child=spawn(process.execPath,['--import','tsx','-e',code],{windowsHide:true});let out='';child.stdout.on('data',b=>out+=b);child.stderr.resume();child.on('error',reject);child.on('exit',n=>n?reject(Error('child failed')):resolve(out));
 })}
 try{const result=await Promise.all([claim('one-key'),claim('two-key')]);assert.deepEqual(result.sort(),['loser','winner']);}finally{rmSync(dir,{recursive:true,force:true})}
});

test('Owner reconciliation fences old executor and permits next task, without reissuing previous task',()=>{
 const {db,store,tick}=fixture();try{
 const a=store.claim(scope,'ack','claim-key');tick(1001);store.expire();
 assert.throws(()=>store.reconcile('ack',a.fence,'cancelled','Stopped',''));
 store.reconcile('ack',a.fence,'cancelled','Stopped','Owner verified worker stopped and reconciled actual state');
 assert.throws(()=>store.complete(scope,'ack',a.leaseId,a.fence,'done','OK'));
 assert.throws(()=>store.claim(scope,'ack','new-key'));
 store.claim(scope,'ack2','next-key');
 }finally{db.close()}
});

test('recovery route requires local Owner; stale reconciliation rejected',async()=>{
 const express=(await import('express')).default;
 const {mountExternalWorkerRecovery}=await import('../src/externalWorkerRecovery.ts');
 const {db,store,tick}=fixture();const lease=store.claim(scope,'ack','claim-key');tick(1001);
 const app=express();app.use(express.json());const router=express.Router();let retired='';
 mountExternalWorkerRecovery(router,store,req=>req.get('x-owner-token')==='fixture-owner',id=>retired=id);app.use('/api',router);
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));
 const addr=server.address() as {port:number};const url=`http://127.0.0.1:${addr.port}/api/external-workers/recovery`;
 try{
 assert.equal((await fetch(url)).status,403);
 assert.equal((await fetch(url,{headers:{'x-owner-token':'wrong'}})).status,403);
 const headers={'x-owner-token':'fixture-owner','content-type':'application/json'};
 assert.equal((await (await fetch(url,{headers})).json() as any[]).length,1);
 const body={taskId:'ack',fence:lease.fence,status:'cancelled',result:'Stopped',note:'Owner verified actual effects and worker stopped'};
 assert.equal((await fetch(url,{method:'POST',headers,body:JSON.stringify({...body,fence:99})})).status,409);
 assert.equal((await fetch(url,{method:'POST',headers,body:JSON.stringify(body)})).status,200);assert.equal(retired,'ack');
 assert.throws(()=>store.complete(scope,'ack',lease.leaseId,lease.fence,'done','OK'));
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));db.close()}
});

test('migration rollback only permits unused schema and preserves original tasks',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'lease-migration-')),path=join(dir,'db.sqlite');let db=new DatabaseSync(path);schema(db);db.close();
 function cli(args:string[]) {return new Promise<number|null>((resolve,reject)=>{const child=spawn(process.execPath,['--import','tsx','scripts/migrate-external-workers.ts','--database',path,...args],{windowsHide:true,stdio:'ignore'});child.on('error',reject);child.on('exit',resolve);});}
 try{
 assert.equal(await cli(['--backup',join(dir,'before.sqlite')]),0);
 db=new DatabaseSync(path);assert.equal(db.prepare('SELECT count(*) n FROM tasks').get()!.n,4);db.close();
 assert.equal(await cli(['--rollback','--backup',join(dir,'before-down.sqlite')]),0);
 db=new DatabaseSync(path);assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='external_worker_leases'").get()!.n,0);
 const s=new ExternalWorkerLeases(db,['nhang']);s.claim(scope,'ack','claim-key');db.close();
 assert.notEqual(await cli(['--rollback','--backup',join(dir,'blocked.sqlite')]),0);
 db=new DatabaseSync(path);assert.equal(db.prepare('SELECT count(*) n FROM external_worker_leases').get()!.n,1);db.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('legacy executing data is reserved for reconciliation; parked W1 is never activated',()=>{
 const {db,store}=fixture();try{
 db.exec("UPDATE tasks SET status='running',started_at=1 WHERE id='ack'");
 store.recover();assert.throws(()=>store.claim(scope,'ack2','claim-key'));
 assert.equal(db.prepare("SELECT state FROM external_worker_leases WHERE task_id='ack'").get()!.state,'recovery');
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='w1'").get()!.status,'queued');
 store.reconcile('ack',1,'cancelled','Stopped','Owner confirmed old executor stopped');
 store.claim(scope,'ack2','claim-key');
 }finally{db.close()}
});

test('ACK mode denies all execution before Owner binds one task; cannot bind W1',()=>{
 const {db}=fixture();try{
 db.exec("UPDATE tasks SET title='ModularChar W1-A1' WHERE id='w1'");
 const store=new ExternalWorkerLeases(db,['nhang'],1,1000,()=>1000,()=>{},true);
 assert.deepEqual(store.taskScope('nhang'),[]);
 assert.throws(()=>store.claim({...scope,taskIds:undefined},'ack','claim-key'));
 assert.throws(()=>store.bindAck('nhang','w1'));
 assert.throws(()=>store.bindAck('nhang','ack')); // Historic row without a persisted assignment.
 store.enqueue('ack');
 store.bindAck('nhang','ack');assert.deepEqual(store.taskScope('nhang'),['ack']);
 assert.throws(()=>store.claim({...scope,taskIds:undefined},'w1','claim-key'));
 assert.throws(()=>store.bindAck('nhang','ack2'));
 store.claim(scope,'ack','claim-key');
 }finally{db.close()}
});

test('an acknowledged event stays dormant without a claim across capacity signals',()=>{
 const {db,store,tick}=fixture();try{
 store.enqueue('ack');const id=store.pending()[0].event_id;
 store.delivered('ack',true);assert.equal(store.pending().length,0);
 tick(60000); store.recover();
 assert.equal(store.pending().length,0);
 assert.equal(db.prepare('SELECT event_id FROM external_worker_outbox WHERE task_id=?').get('ack')!.event_id,id);
 assert.equal(db.prepare("SELECT status FROM tasks WHERE id='ack'").get()!.status,'queued');
 store.claim(scope,'ack','claim-key');assert.equal(store.pending().length,0);
 }finally{db.close()}
});
