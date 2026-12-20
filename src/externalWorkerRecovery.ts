import type { Router, Request } from 'express';
import { channel } from 'node:diagnostics_channel';
import { z } from 'zod';
import { localRequest } from './hubRuntime.ts';
import type { ExternalWorkerLeases } from './externalWorkerLeases.ts';
import { McpOAuthError } from './mcpOAuth.ts';
export function mountExternalWorkerRecovery(api:Router,store:ExternalWorkerLeases|undefined,isOwner:(req:Request)=>boolean,retire:(taskId:string)=>void) {
 const scope=api.route('/external-workers/ack-scope');
 scope.all((req,res,next)=>{if(!store?.testMode)return res.sendStatus(404);if(!localRequest(req)||!req.get('x-owner-token')||!isOwner(req))return res.sendStatus(403);next();});
 scope.post((req,res)=>{
   const parsed=z.strictObject({agentId:z.string().min(1).max(128),taskId:z.string().min(1).max(128)}).safeParse(req.body);
   if(!parsed.success)return res.sendStatus(400);
   try{const a=parsed.data,result=store!.bindAck(a.agentId,a.taskId);channel('office.external-worker.capacity').publish({db:store!.db});res.json(result);}
   catch(error){if(error instanceof McpOAuthError)return res.status(error.statusCode).json({error:error.message});throw error;}
 });
 const route=api.route('/external-workers/recovery');
 route.all((req,res,next)=>{
   if(!store) return res.sendStatus(404);
   if(!localRequest(req) || !req.get('x-owner-token') || !isOwner(req)) return res.sendStatus(403);
   next();
 });
 route.get((_req,res)=>{
   store!.expire();
   res.json(store!.db.prepare("SELECT task_id,agent_id,project_id,fence,state,started,expires,deadline FROM external_worker_leases WHERE state='recovery'").all());
 });
 route.post((req,res)=>{
   const input=z.strictObject({taskId:z.string().min(1).max(128),fence:z.int().positive(),status:z.enum(['done','failed','cancelled']),result:z.string().min(1).max(2000),note:z.string().min(1).max(2000)}).safeParse(req.body);
   if(!input.success) return res.sendStatus(400);
   try {
     store!.expire();
     const a=input.data, result=store!.reconcile(a.taskId,a.fence,a.status,a.result,a.note);
     retire(a.taskId);
     channel('office.external-worker.capacity').publish({db:store!.db});
     res.json(result);
   }catch(error) {if(error instanceof McpOAuthError) return res.status(error.statusCode).json({error:error.message});throw error;}
 });
}
