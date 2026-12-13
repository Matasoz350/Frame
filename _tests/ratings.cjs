const fs=require("node:fs"),assert=require("node:assert/strict"),vm=require("node:vm");
const code=fs.readFileSync("_worker/imdb.txt","utf8");
const js=fs.readFileSync("frame-live.js","utf8");
const id="tt0816692",movie={id:-157336,imdbId:id,rating:8.5,ratingSource:"TMDB"};
let calls=0,mode="ok";
const cache=new Map();
const route=vm.runInNewContext('(async (url,env,ctx)=>{'+code+'})',{
  Request,URL,AbortSignal,reply:(data,status=200,headers)=>Response.json(data,{status,headers}),
  caches:{default:{match:k=>cache.get(k.url)?.clone(),put:async(k,v)=>cache.set(k.url,v)}},
  fetch:async (u,options)=>{
    assert.equal(options.redirect,"manual");
    calls++;
    assert.equal(u.searchParams.get("apikey"),"dummy");
    assert.equal(u.searchParams.get("i"),id);
    return Response.json(mode==="limit"?{Error:"Request limit reached!"}:{Response:"True",imdbID:id,imdbRating:mode==="ok"?"8.7":"N/A"});
  }
});
const request=(path,key="dummy")=>route(new URL("https://example.org"+path),{OMDB_API_KEY:key},{waitUntil(){}});
(async()=>{
 const path="/imdb/"+id;
 assert.equal((await request("/imdb/bad")).status,400);
 assert.equal((await request(path,"")).status,503);
 assert.equal(calls,0);
 const src=js.slice(js.indexOf("  const scores = new Map()"),js.indexOf("  releaseLabel = function"));
 const storage=new Map();
 const rating={},tile={classList:{contains:()=>true}},row={classList:{contains:()=>false},querySelector:()=>rating};
 const ctx={personalLabel:()=>"",localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},posterAttributes:()=>"",api:async p=>(await request(p)).json(),document:{querySelectorAll:()=>[row,tile]},minutesLabel:()=>"",icon:()=>"",escapeHTML:x=>x,ratingLabel:m=>m.rating.toFixed(1)};
 vm.runInNewContext(src+";this.load=loadRating;",ctx);
 const initial=ctx.movieMetadata(movie);
 assert.match(initial,/class="imdb">IMDb/);
 assert.match(initial,/>—</);
 assert.doesNotMatch(initial+ctx.movieTile(movie),/TMDB|8\.5/);
 assert.match(ctx.movieTile(movie),/IMDb —/);
 await Promise.all([ctx.load(movie),ctx.load(movie)]);
 assert.equal(calls,1);
 assert.match(ctx.movieMetadata(movie),/class="imdb"/);
 assert.match(ctx.movieMetadata(movie),/>8.7</);
 assert.equal(movie.rating,8.5);
 assert.equal(rating.textContent,"8.7");
 assert.equal(tile.textContent,"IMDb 8.7");
 const restart={...ctx};
 vm.runInNewContext(src+";this.load=loadRating;",restart);
 assert.match(restart.movieMetadata(movie),/>8.7</);
 assert.match(restart.movieTile(movie),/IMDb 8.7/);
 await restart.load(movie);
 assert.equal(calls,1);
 for(const value of [null,11,0]){
   const missing={...ctx,localStorage:null,api:async()=>({imdbID:id,imdbRating:value})};
   vm.runInNewContext(src+";this.load=loadRating;",missing);
   await missing.load(movie);
   assert.match(missing.movieMetadata(movie),/>—</);
   assert.doesNotMatch(missing.movieTile(movie),/TMDB|8\.5/);
 }
 const res=await request(path);
 assert.deepEqual(await res.json(),{imdbID:id,imdbRating:8.7});assert.equal(calls,1);
 cache.clear();mode="limit";assert.equal((await request(path)).status,429);
 mode="none";assert.equal((await (await request(path)).json()).imdbRating,null);
 console.log("Passed rating badge, matching, caching, duplicate calls, missing key, invalid IDs, unavailable scores and quota errors");
})().catch(e=>{console.error(e);process.exit(1)});
