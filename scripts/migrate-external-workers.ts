import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ExternalWorkerLeases } from '../src/externalWorkerLeases.ts';
const {values}=parseArgs({options:{database:{type:'string'},backup:{type:'string'},rollback:{type:'boolean'}}});
if(!values.database || !existsSync(values.database) || !values.backup || existsSync(values.backup)) throw Error('Supply --database and a new private --backup path');
const db=new DatabaseSync(values.database);
try{
 await backup(db,values.backup);
 if(values.rollback){
   if(db.prepare('SELECT 1 FROM external_worker_leases UNION ALL SELECT 1 FROM external_worker_outbox LIMIT 1').get()) throw Error('Rollback blocked: retain assignment and lease history; reconcile and stop workers before code rollback');
   db.exec('BEGIN IMMEDIATE; DROP TABLE external_worker_test_scope; DROP TABLE external_worker_outbox; DROP TABLE external_worker_leases; DROP TABLE external_worker_migrations; COMMIT;');
 }else new ExternalWorkerLeases(db,[]);
 console.log(JSON.stringify({migration:values.rollback?'rolled-back-unused-schema':'v1',backupCreated:true}));
}finally{db.close()}
