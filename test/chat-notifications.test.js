import test from 'node:test';
import assert from 'node:assert/strict';
import { isPushEndpoint, registerChatNotifications } from '../chat-notifications.js';
const assignmentId = '11111111-1111-4111-8111-111111111111';
const messageId = '22222222-2222-4222-8222-222222222222';
const otherMessage = '33333333-3333-4333-8333-333333333333';
const endpoint = 'https://fcm.googleapis.com/fcm/send/test';
function fixture() {
  const tables = {
    web_push_config:[], web_push_subscriptions:[], order_messages:[],
    clients:[{id:'client',name:'Client Name'}],users:[{id:'partner',full_name:'Partner Name'}],
    order_assignments:[{id:assignmentId,partner_id:'partner',status:'in_progress',order_id:'order',users:{full_name:'Partner Name'},cart_requests:{client_id:'client',status:'contacted',clients:{name:'Client Name'}}}]
  };
  const sent = [], routes = new Map(); let generated = 0;
  const push = {generateVAPIDKeys(){generated++;return {publicKey:'public-key',privateKey:'private-key'};},async sendNotification(subscription,payload,options){sent.push({subscription,payload:JSON.parse(payload),options});if(subscription.endpoint.endsWith('/gone'))throw {statusCode:410};}};
  const supabase = {from(name){
    let filters=[],patch,insertion,upsertOptions,single=false,removing=false;
    const value=(row,key)=>key.split('.').reduce((v,k)=>v?.[k],row);
    const query={
      select(){return this;}, eq(k,v){filters.push(r=>value(r,k)===v);return this;},
      neq(k,v){filters.push(r=>value(r,k)!==v);return this;},is(k,v){filters.push(r=>(value(r,k)??null)===v);return this;},
      in(k,vs){filters.push(r=>vs.includes(value(r,k)));return this;},
      single(){single=true;return this;},maybeSingle(){single=true;return this;},
      upsert(data,options){insertion=data;upsertOptions=options;return this;},
      update(data){patch=data;return this;},delete(){removing=true;return this;},
      then(resolve,reject){
        if(insertion){const existing=tables[name].find(row=>row[upsertOptions.onConflict]===insertion[upsertOptions.onConflict]);if(!existing)tables[name].push({...insertion});else if(!upsertOptions.ignoreDuplicates)Object.assign(existing,insertion);}
        let selected=tables[name].filter(row=>filters.every(f=>f(row)));
        if(patch)selected.forEach(row=>Object.assign(row,patch));
        if(removing)tables[name]=tables[name].filter(row=>!selected.includes(row));
        return Promise.resolve({data:structuredClone(single ? selected[0]||null : selected)}).then(resolve,reject);
      }
    };return query;
  },async rpc(_name,{assignment_ids,actor_role}) {return {data:assignment_ids.map(id=>({assignment_id:id,last_message:null,unread_count:tables.order_messages.filter(m=>m.assignment_id===id&&m.sender_role!==actor_role&&!m.read_at).length}))};}};
  class HttpError extends Error {constructor(status,message){super(message);this.status=status;}}
  const app=Object.fromEntries(['get','post','delete'].map(method=>[method,(path,...handlers)=>routes.set(method+' '+path,handlers.at(-1))]));
  const deps={supabase,messageAuth(){},messageActor:async req=>req.actor,messageAssignment:async (id,actor)=>{if(id!==assignmentId||!['client','partner'].includes(actor.id))throw new HttpError(403,'Not your assignment');return tables.order_assignments[0];},loadAssignmentsMeta:async()=>({}),getEffectiveAssignStatus:row=>row.status,wrap:fn=>fn,db:r=>r.data,parse:(schema,v)=>schema.parse(v),HttpError,push};
  const notify=registerChatNotifications(app,deps);
  async function request(method,path,actor,body={},params={}){let result;await routes.get(method+' '+path)({actor,body,params},{set(){return this;},json(value){result=value;}});return result;}
  return {tables,sent,notify,request,get generated(){return generated;}};
}
const client={id:'client',role:'client'},partner={id:'partner',role:'partner'};
const subscription={endpoint,keys:{p256dh:'a'.repeat(87),auth:'b'.repeat(22)}};

test('push endpoint validation only permits supported HTTPS push providers',()=>{
  assert.ok(isPushEndpoint(endpoint));assert.ok(isPushEndpoint('https://web.push.apple.com/Q/test'));
  for(const value of ['http://fcm.googleapis.com/test','https://localhost/test','https://fcm.googleapis.com.example.org/test','https://user:pass@fcm.googleapis.com/test','https://127.0.0.1/test'])assert.equal(isPushEndpoint(value),false);
});
test('VAPID config is generated once and only the public key is returned',async()=>{
  const f=fixture(); const path='/api/chat/push/config';
  assert.deepEqual(await f.request('get',path,client),{publicKey:'public-key'});
  await f.request('get',path,partner);assert.equal(f.generated,1);
  assert.equal(f.tables.web_push_config[0].private_key,'private-key');
});
test('subscription switches ownership and another account cannot delete it',async()=>{
  const f=fixture();const path='/api/chat/push/subscriptions';
  await f.request('post',path,client,subscription);
  assert.equal(f.tables.web_push_subscriptions[0].client_id,'client');
  await f.request('post',path,partner,subscription);
  assert.equal(f.tables.web_push_subscriptions.length,1);
  assert.equal(f.tables.web_push_subscriptions[0].client_id,null);
  await f.request('delete',path,client,{endpoint});assert.equal(f.tables.web_push_subscriptions.length,1);
  await f.request('delete',path,partner,{endpoint});assert.equal(f.tables.web_push_subscriptions.length,0);
});
test('read acknowledgement only marks displayed incoming messages for the authorized order',async()=>{
  const f=fixture();f.tables.order_messages.push(
    {id:messageId,assignment_id:assignmentId,sender_role:'partner',read_at:null},
    {id:otherMessage,assignment_id:assignmentId,sender_role:'partner',read_at:null},
    {id:'44444444-4444-4444-8444-444444444444',assignment_id:assignmentId,sender_role:'client',read_at:null},
    {id:'55555555-5555-4555-8555-555555555555',assignment_id:'another-order',sender_role:'partner',read_at:null});
  await f.request('post','/api/assignments/:id/messages/read',client,{ids:[messageId,'44444444-4444-4444-8444-444444444444','55555555-5555-4555-8555-555555555555']},{id:assignmentId});
  assert.ok(f.tables.order_messages[0].read_at);
  assert.ok(f.tables.order_messages.slice(1).every(row=>row.read_at===null));
  await assert.rejects(f.request('post','/api/assignments/:id/messages/read',{id:'outsider',role:'client'},{ids:[otherMessage]},{id:assignmentId}),e=>e.status===403);
});
test('inbox excludes other owners and cancelled/unaccepted assignments',async()=>{
  const f=fixture();
  assert.equal((await f.request('get','/api/chat/inbox',client)).data[0].name,'Partner Name');
  assert.equal((await f.request('get','/api/chat/inbox',partner)).data[0].name,'Client Name');
  assert.equal((await f.request('get','/api/chat/inbox',{id:'other',role:'client'})).data.length,0);
  f.tables.order_assignments[0].status='assigned';assert.equal((await f.request('get','/api/chat/inbox',client)).data.length,0);
  f.tables.order_assignments[0].status='in_progress';f.tables.order_assignments[0].cart_requests.status='cancelled';
  assert.equal((await f.request('get','/api/chat/inbox',client)).data.length,0);
});
test('push goes only to the counterpart and expired subscriptions are cleaned up',async()=>{
  const f=fixture();
  await f.request('post','/api/chat/push/subscriptions',client,subscription);
  await f.request('post','/api/chat/push/subscriptions',partner,{...subscription,endpoint:endpoint+'/gone'});
  await f.notify(f.tables.order_assignments[0],client,{id:messageId,message:'Hello'});
  assert.equal(f.sent.length,1);assert.equal(f.sent[0].payload.recipientRole,'partner');
  assert.equal(f.sent[0].payload.title,'Client Name');assert.equal(f.sent[0].payload.url,'/dashboard.html?chat='+assignmentId);
  assert.equal(f.tables.web_push_subscriptions.length,1);
  await f.notify(f.tables.order_assignments[0],partner,{id:otherMessage,message:'Reply'});
  assert.equal(f.sent[1].payload.recipientRole,'client');assert.match(f.sent[1].payload.url,/client-dashboard/);
});
