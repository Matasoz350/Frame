import fs from 'node:fs';
import assert from 'node:assert/strict';
const js=fs.readFileSync(new URL('../frame-live.js',import.meta.url),'utf8');
// Simulate new tabs sharing one structured-clone store, with independent sessionStorage.
const boot=Function('indexedDB','sessionStorage','localStorage','$','PREFIX',
  js.slice(js.indexOf('  const profileURL'),js.indexOf('  window.addEventListener("online"'))+
  ';return {restoreLogin,forgetLogin,save(user,first){account=user;return cacheAccount(first)}}');
let row;
const indexedDB={open(){
  const req={result:{close(){},transaction(){
    const tx={objectStore(){return {
      get(){const r={result:structuredClone(row)};queueMicrotask(()=>{r.onsuccess();tx.oncomplete()});return r},
      put(data){row=structuredClone(data)},delete(){row=undefined}
    }}};
    return tx;
  }}};
  queueMicrotask(()=>req.onsuccess());
  return req;
}};
const launch=(previous=null)=>boot(indexedDB,{getItem:()=>JSON.stringify(previous),removeItem(){previous=null}},{setItem(){}},()=>null,"frame-live-v1-");
const user={code:{id:"example",secret:crypto.randomUUID()},base:{name:"Example",saved:[{id:-1}],watched:[],actors:[]},revision:1};
const first=launch();
assert.equal(await first.restoreLogin(),null);
await first.save(user,true);
assert.equal(row.key.extractable,false);
assert(!JSON.stringify(row).includes(user.code.secret));
const second=launch();
assert.deepEqual(await second.restoreLogin(),user);
user.pending={...user.base,photo:"data:image/jpeg;base64,YWJj",watched:[{id:-3}]};
await second.save(user,false);
const third=launch();
assert.deepEqual(await third.restoreLogin(),user);
await third.forgetLogin();
await second.save(user,false);
assert.equal(await launch().restoreLogin(),null);
const legacy=launch(user);
await legacy.save(await legacy.restoreLogin(),true);
assert.deepEqual(await launch().restoreLogin(),user);
console.log("Passed encrypted persistence, restart, pending edits, logout, stale tab and session migration");
