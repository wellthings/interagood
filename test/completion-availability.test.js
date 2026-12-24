import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { z } from 'zod';
const source=fs.readFileSync(new URL('../server.js',import.meta.url),'utf8');
const start=source.indexOf("app.patch(\n  '/api/users/:uuid/orders/:assignmentId'");
const route=source.slice(start,source.indexOf('registerVideoCalls(app',start));
class HttpError extends Error {constructor(status,message){super(message);this.status=status;}}
function fixture(finished=true) {
  let handler;const events=[];
  const existing={id:'assignment',order_id:'order',partner_id:'partner',status:'in_progress'};
  const context=vm.createContext({
    app:{patch(_path,_auth,fn){handler=fn;}},auth(){},wrap:fn=>fn,z,parse:(schema,value)=>schema.parse(value),HttpError,
    getUser:async()=>({id:'partner',username:'person'}),loadAssignmentsMeta:async()=>({}),
    db:result=>result.data,
    supabase:{from(){return {select(){return this;},eq(){return this;},async maybeSingle(){return {data:existing};}};},async rpc(name,args){events.push({name,args});return {data:finished};}},
    updateUser:async(id,updates)=>{events.push({id,updates});}
  });
  vm.runInContext(route,context);
  return {events,async complete(){let response;await handler({params:{uuid:'partner',assignmentId:'assignment'},body:{status:'completed'}},{json(data){response=data;}});return response;}};
}
test('confirmed completion restores online status after the database completes the assignment',async()=>{
  const f=fixture();const result=await f.complete();
  assert.equal(result.status,'completed');assert.equal(result.is_online,true);
  assert.equal(f.events[0].name,'finish_confirmed_assignment');assert.equal(f.events[0].args.p_partner,'partner');
  assert.equal(f.events[1].id,'partner');assert.equal(f.events[1].updates.is_online,true);
});
test('missing confirmation cannot restore availability or complete an order',async()=>{
  const f=fixture(false);await assert.rejects(f.complete(),error=>error.status===409);
  assert.equal(f.events.length,1);
});
test('Busy list excludes completed contracts but retains other active contracts',async()=>{
  const rows=[{id:'completed',order_id:'done-order',partner_id:'free-partner',status:'completed'},
    {id:'active',order_id:'active-order',partner_id:'busy-partner',status:'in_progress'},
    {id:'done',order_id:'done-order',partner_id:'busy-partner',status:'completed'}];
  const context=vm.createContext({
    loadAssignmentsMeta:async()=>({}),getEffectiveAssignStatus:row=>row.status,
    loadOrdersAndItemsForAssignments:async()=>({orderMap:new Map([['done-order',{status:'closed'}],['active-order',{status:'contacted'}]]),clientMap:new Map(),itemsByAssign:new Map(),itemsByOrder:new Map()}),
    resolveAssignmentUnits:()=>[],
    supabase:{from(){let selected=rows;return {select(){return this;},not(){return this;},in(_key,values){selected=selected.filter(row=>values.includes(row.status));return this;},order(){return this;},async limit(){return {data:selected};}};}}
  });
  const a=source.indexOf('const loadBusyAssignmentsMap =');const b=source.indexOf('\n};',a)+3;
  vm.runInContext(source.slice(a,b)+'\nthis.getBusy = loadBusyAssignmentsMap;',context);
  const {map}=await context.getBusy();assert.equal(map.has('free-partner'),false);assert.equal(map.get('busy-partner').length,1);
});
