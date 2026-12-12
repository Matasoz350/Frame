import assert from "node:assert/strict";
import worker,{Profile} from "./worker.mjs";
import fs from 'node:fs';
const stores=new Map();
const env={PROFILES:{idFromName:s=>s,get(id){
  if(!stores.has(id)){
    const map=new Map();
    map.put=map.set;
    map.transaction=fn=>fn(map);
    stores.set(id,map)
  }
  return new Profile({storage:stores.get(id)})
}}};
const fetch=async(url,options)=>{
 const req=new Request(url,options);
 if(options.body)req.headers.set('Content-Length',String(options.body.length));
 return worker.fetch(req,env);
};
const js=fs.readFileSync(new URL("../frame-live.js",import.meta.url),"utf8");
const {exchange,credentials,mergeLists}=Function("fetch","PREFIX",js.slice(js.indexOf("  const profileURL"),js.indexOf("  window.addEventListener(\"online\""))+";return {exchange,credentials,mergeLists}")(fetch,"frame-live-v1-");
const newCode=()=>crypto.randomUUID().replaceAll("-","");
const password = crypto.randomUUID();
let code=await credentials("User.one",password,true);
const empty={name:'Frame Guest',saved:[],watched:[],actors:[],photo:"data:image/jpeg;base64,"+"a".repeat(30000)};
const first={...empty,saved:[{id:-1,title:"private title"}]};
assert.equal(await exchange(code,0,first),1);
assert.deepEqual((await exchange(code)).base,first);
assert.equal(await exchange(code,0,empty),null);
await assert.rejects(exchange(newCode()),/unavailable/);
const second={...first,actors:[{id:"Oliver"}],saved:[...first.saved,{id:-2}]};
assert.equal(await exchange(code,1,second),2);
assert.equal(await exchange(code,1,empty),null);
const merge=mergeLists(first,empty,(await exchange(code)).base);
assert.deepEqual(merge.saved,[{id:-2}]);
assert.deepEqual(merge.actors,second.actors);
assert.equal(await exchange(code,2,merge),3);
assert.deepEqual((await exchange(code)).base,merge);
for(const [id,m] of stores)assert(!JSON.stringify([id,...m]).includes("Oliver"));
console.log("Passed encrypted account creation and sign-in, invalid key, CAS conflict, cross-device add/remove merge, storage privacy");

const other=await credentials("user.ONE",password,false);
assert.deepEqual((await exchange(other)).base,merge);
const duplicate=await credentials("user.one",crypto.randomUUID(),true);
assert.equal(await exchange(duplicate,0,empty),null);
await assert.rejects(credentials("ab","123",true),/letters/);
await assert.rejects(credentials("good","12345678",true),/9/);
await credentials("good","123456789",true);
await assert.rejects(credentials("unknown",password,false),/username/);
const wrong=await credentials("user.one",crypto.randomUUID(),false);
await assert.rejects(exchange(wrong,3,empty),/username/);
assert.deepEqual((await exchange(other)).base,merge);
for(let i=0;i<8;i++) await assert.rejects(exchange(wrong),/username/);
await assert.rejects(exchange(wrong),/Too many/);
const legacy=newCode();
assert.equal(await exchange(legacy,0,first),1);
assert.deepEqual((await exchange(legacy)).base,first);
for(const m of stores.values()) {
  const serialized=JSON.stringify([...m]);
  assert(!serialized.includes(password));
  assert(!serialized.includes(code.secret));
}
console.log("Passed second device, duplicate registration, invalid input, wrong password, throttling, legacy import");
