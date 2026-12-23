import test from 'node:test';
import assert from 'node:assert/strict';
import { registerVideoCalls } from '../video-calls.js';

const assignmentId = '11111111-1111-4111-8111-111111111111';
const callId = '22222222-2222-4222-8222-222222222222';
function fixture() {
  const assignments = [{ id:assignmentId, partner_id:'partner', status:'in_progress', order_id:'order', cart_requests:{ client_id:'client', status:'contacted' } }];
  const calls = [];
  const routes = new Map();
  const supabase = { from(name) {
    const rows = name === 'order_assignments' ? assignments : calls;
    let filters = [], patch, inserted, single = false;
    const value = (row, field) => field.split('.').reduce((v, key) => v?.[key], row);
    const query = {
      select() { return this; },
      eq(k,v) { filters.push(r=>value(r,k)===v); return this; },
      neq(k,v) { filters.push(r=>value(r,k)!==v); return this; },
      gt(k,v) { filters.push(r=>value(r,k)>v); return this; },
      lte(k,v) { filters.push(r=>value(r,k)<=v); return this; },
      update(v) { patch=v; return this; },
      insert(v) { inserted=v; return this; },
      single() { single=true; return this; },
      maybeSingle() { single=true; return this; },
      then(resolve,reject) {
        try {
          if (inserted) rows.push({id:callId,status:'ringing',expires_at:new Date(Date.now()+45000).toISOString(),...inserted});
          const selected=rows.filter(r=>filters.every(f=>f(r)));
          if(patch) selected.forEach(r=>Object.assign(r,patch));
          return Promise.resolve({data:structuredClone(single ? selected[0] || null : selected)}).then(resolve,reject);
        } catch(e) { return Promise.reject(e).then(resolve,reject); }
      }
    }; return query;
  }};
  class HttpError extends Error { constructor(status,message){super(message);this.status=status;} }
  const app = Object.fromEntries(['get','post'].map(method=>[method,(path,...handlers)=>routes.set(method+' '+path,handlers.at(-1))]));
  registerVideoCalls(app, {supabase, auth(){}, getClient:async req=>({id:req.actor}), loadAssignmentsMeta:async()=>({}),getEffectiveAssignStatus:row=>row.status,wrap:fn=>fn,db:r=>r.data,parse:(schema,value)=>schema.parse(value),HttpError});
  async function request(method,path,actor,body={},params={}) {
    let output;
    await routes.get(method+' '+path)({actor,auth:{sub:actor},body,params},{set(){return this;},json(value){output=value;}});
    return output;
  }
  return {request,calls,assignments};
}
process.env.AGORA_APP_ID = '0'.repeat(32);
process.env.AGORA_APP_CERTIFICATE = '1'.repeat(32);

test('audio call persists mode, requires recipient acceptance, and ends', async()=>{
  const {request,calls}=fixture();
  const started=await request('post','/api/client/video-calls','client',{assignment_id:assignmentId,media_type:'audio'});
  assert.equal(started.call.media_type,'audio');
  assert.equal(started.call.client_id,'client');
  const action='/api/client/video-calls/:id/:action';
  await assert.rejects(request('post',action,'client',{}, {id:callId,action:'token'}),e=>e.status===409);
  await assert.rejects(request('post',action,'client',{}, {id:callId,action:'accept'}),e=>e.status===403);
  const incoming=await request('get','/api/users/:uuid/video-calls','partner');
  assert.equal(incoming.call.media_type,'audio');
  const accepted=await request('post','/api/users/:uuid/video-calls/:id/:action','partner',{}, {id:callId,action:'accept'});
  assert.equal(accepted.call.status,'active');
  const token=await request('post',action,'client',{}, {id:callId,action:'token'});
  assert.equal(token.channel,callId);
  assert.ok(token.token);
  await request('post',action,'client',{}, {id:callId,action:'end'});
  assert.equal(calls[0].status,'ended');
  assert.equal((await request('get','/api/users/:uuid/video-calls','partner')).call,null);
});

test('unrelated actors, unaccepted and cancelled orders cannot start calls', async()=>{
  const {request,assignments}=fixture();
  const start=(actor='client')=>request('post','/api/client/video-calls',actor,{assignment_id:assignmentId});
  await assert.rejects(start('other-client'),e=>e.status===404);
  assignments[0].status='assigned';
  await assert.rejects(start(),e=>e.status===409);
  assignments[0].status='in_progress'; assignments[0].cart_requests.status='cancelled';
  await assert.rejects(start(),e=>e.status===409);
});

test('expired calls disappear and cannot be answered', async()=>{
  const {request,calls}=fixture();
  await request('post','/api/client/video-calls','client',{assignment_id:assignmentId,media_type:'video'});
  calls[0].expires_at=new Date(Date.now()-1000).toISOString();
  assert.equal((await request('get','/api/users/:uuid/video-calls','partner')).call,null);
  await assert.rejects(request('post','/api/users/:uuid/video-calls/:id/:action','partner',{}, {id:callId,action:'accept'}),e=>e.status===409);
});
