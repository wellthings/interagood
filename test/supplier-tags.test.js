import test from 'node:test';
import assert from 'node:assert/strict';
import { supplierTagsSchema, registerSupplierTags } from '../supplier-tags.js';
const tags=['Cement','Steel','Paint','Tiles','Plywood'];
test('requires five distinct nonempty tags and normalizes whitespace',()=>{
  assert.equal(supplierTagsSchema.safeParse(tags.slice(0,4)).success,false);
  assert.equal(supplierTagsSchema.safeParse([...tags.slice(0,4),' cement ']).success,false);
  assert.equal(supplierTagsSchema.safeParse([...tags.slice(0,4),'   ']).success,false);
  assert.equal(supplierTagsSchema.safeParse([...tags,'a'.repeat(41)]).success,false);
  assert.equal(supplierTagsSchema.safeParse(Array.from({length:9},(_,i)=>'Tag '+i)).success,false);
  assert.equal(supplierTagsSchema.safeParse(Array.from({length:8},(_,i)=>'Tag '+i)).success,true);
  assert.deepEqual(supplierTagsSchema.parse(['  Wall   Paint ',...tags.slice(1)]),['Wall Paint',...tags.slice(1)]);
  assert.equal(supplierTagsSchema.safeParse(['सीमेंट','लकड़ी','पेंट','टाइल्स','लोहा']).success,true);
});
function fixture(role='supplier',status='approved'){
  let handler;const writes=[];
  class HttpError extends Error {constructor(status,message){super(message);this.status=status;}}
  registerSupplierTags({patch(_path,_auth,fn){handler=fn;}},{auth(){},wrap:fn=>fn,getUser:async()=>({id:'supplier-id',role,kyc_status:status}),updateUser:async(id,data)=>writes.push({id,data}),parse:(schema,value)=>schema.parse(value),HttpError});
  return {writes,async save(value){let output;await handler({params:{uuid:'supplier-id'},body:{supplier_tags:value}},{json(data){output=data;}});return output;}};
}
test('approved supplier persists the complete list and returns saved tags',async()=>{
  const f=fixture();const result=await f.save(tags);
  assert.equal(f.writes[0].id,'supplier-id');assert.deepEqual(f.writes[0].data.supplier_tags,tags);assert.deepEqual(result.supplier_tags,tags);
});
test('invalid lists and non-supplier accounts cannot update tags',async()=>{
  const f=fixture();await assert.rejects(f.save(tags.slice(0,4)));assert.equal(f.writes.length,0);
  for(const role of ['partner','architect'])await assert.rejects(fixture(role).save(tags),e=>e.status===403);
  await assert.rejects(fixture('supplier','pending').save(tags),e=>e.status===409);
});
