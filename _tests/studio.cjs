const fs=require("node:fs"), assert=require("node:assert/strict");
const js=fs.readFileSync("frame-live.js","utf8");
const part=(a,b)=>{
 const start=js.indexOf(a),end=js.indexOf(b,start);
 assert(start>=0&&end>start,a);
 return js.slice(start,end);
};
const {mergeJournal,sealRecovery,unlockRecovery,orderLibrary,learnGenres}=Function("bytes","sortBy","document","journal","watchedRecords","bank","recent","normalizedGenre","displayScore",
 part("  function mergeJournal","  // Apply local additions")+
 part("  async function recoveryKey","  function backupPanel")+
 part("  function orderLibrary","  function pickFilm")+
 part("  function learnGenres","  const actorFilms")+
 "return {mergeJournal,sealRecovery,unlockRecovery,orderLibrary,learnGenres}")(
 new TextEncoder(),{watchlist:"duration",watched:"mine"},{createElement:()=>({after(){},setAttribute(){}})},
 {notes:{1:{score:5},2:{score:10}},hidden:{3:{genres:["Horror"]}}},new Map(),
 new Map([[2,{genres:["Drama"]}]]),()=>({signals:{1:{genres:["Action"],weight:-.12}}}),g=>g,m=>m
);
(async()=>{
 const base={display:"A",notes:{1:{text:"One"},2:{text:"Two"}}};
 const local={...base,notes:{1:{text:"Edited"}}};
 const remote={...base,display:"B",notes:{...base.notes,3:{score:10}}};
 assert.deepEqual(mergeJournal(base,local,remote),{display:"B",notes:{1:{text:"Edited"},3:{score:10}}});
 assert.equal(base.notes[1].text,"One");
 const code={id:"a".repeat(64),secret:"b".repeat(64),salt:"c".repeat(32)};
 const file=await sealRecovery(code,"Test passphrase");
 assert(!(await file.text()).includes(code.secret));
 assert.deepEqual(await unlockRecovery(file,"Test passphrase"),code);
 await assert.rejects(unlockRecovery(file,"incorrect"));
 const data=new Uint8Array(await file.arrayBuffer());data[42]^=1;
 await assert.rejects(unlockRecovery(new Blob([data]),"Test passphrase"));
 const tools={firstElementChild:{after(){}}};
 for(const key of ["watchlist","watched"]){
   const list=orderLibrary([{id:1,runtime:120},{id:3},{id:2,runtime:85}],key,tools,()=>{});
   assert.deepEqual(list.map(m=>m.id),[2,1,3]);
 }
 const map=new Map();learnGenres(map);
 assert(map.get("Drama")>0&&map.get("Action")<0&&map.get("Horror")<0);
 const route=Function("url","env","ctx","fetch","caches","reply","return (async()=>{"+fs.readFileSync("_worker/discovery.txt","utf8")+"})()");
 const request=path=>route(new URL("https://example.org"+path),{TMDB_TOKEN:"test"},{waitUntil(){}},async u=>{
   assert(u.startsWith("https://api.themoviedb.org/3/"));
   return Response.json({results:u.includes("trending")?[{id:1},{adult:true}]:{LT:{rent:[]},US:{}}});
 },{default:{match(){},put:async()=>{}}},v=>Response.json(v));
 assert.deepEqual(await (await request("/trending/movie/week")).json(),{results:[{id:1}]});
 assert.deepEqual(await (await request("/movie/1?append_to_response=watch%2Fproviders")).json(),{"watch/providers":{results:{LT:{rent:[]}}}});
 assert.equal(await request("/movie/1?append_to_response=credits,videos"),undefined);
 console.log("Passed encrypted recovery, tampering, journal merges, sorting, preferences and discovery routes");
})().catch(err=>{console.error(err);process.exit(1)});
