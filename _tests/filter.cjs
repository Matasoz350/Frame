const assert = require("node:assert/strict");
const vm = require("node:vm");
const js = require("node:fs").readFileSync("frame-live.js","utf8");
const part = (a,b) => js.slice(js.indexOf(a),js.indexOf(b,js.indexOf(a)));
const logic = part("  function filtersForRequest","  function buildSources") +
  part("  function createState","  function sourceKey") +
  part("  function localFilter","  function setupFilters") +
  part("  const scores = new Map()","  movieMetadata = function");
async function run(minimum, ratings, query="") {
  let calls=0;
  const results=ratings.map((r,i)=>({id:-i-1,tmdbId:i+1,rating:i===0?3:9.9,ratingSource:"TMDB",poster_path:"p",genres:[]}));
  const ctx={
    states:new Map(),ready:true,view:"feed",mode:"rated",search:{value:query},displayedState:null,
    appliedFilters:{rating:minimum,genres:[],runtime:999},normalizedGenre:x=>x,
    nextSource:s=>s.loaded?null:(s.loaded=true,{source:{path:"/discover"},cursor:{page:1}}),
    buildSources:()=>[],paint(){},updateEnd(){},document:{querySelectorAll:()=>[]},
    register:x=>x,normalizeMovie:x=>x,isWatched:()=>false,isSavedMovie:()=>false,wasSeen:()=>false,identityKeys:()=>[],
    fullMovie:async m=>Object.assign(m,{imdbId:"tt"+String(m.tmdbId).padStart(7,"0")}),
    api:async path=>{
      if(path==="/discover")return {results,total_pages:1};
      calls++;
      const imdbID=path.slice(6),imdbRating=ratings[Number(imdbID.slice(2))-1];
      if(imdbRating==="limit") throw Error("OMDb daily limit");
      return {imdbID,imdbRating};
    }
  };
  vm.runInNewContext(logic,ctx);
  assert(!("vote_average.gte" in ctx.filtersForRequest()));
  const s=ctx.activeState=ctx.createState();
  await ctx.loadMore(s);
  assert(!s.error || ratings.includes("limit"),s.error);
  return {ctx,s,calls};
}
(async()=>{
  const {s,ctx}=await run(8,[8,7.9,null,8.7]);
  assert.equal(s.items.map(m=>m.id).join(","),"-1,-4");
  assert.equal(ctx.displayScore(s.items[0]).ratingSource,"IMDb");
  const any=await run(0,[null,4,9]);
  assert.equal(any.calls,0);assert.equal(any.s.items.length,3);
  const limit=await run(7,["limit",null]);assert.match(limit.s.error,/unavailable/);assert(!limit.s.items.length);
  const more=await run(9,Array(20).fill(9));
  assert.equal(more.calls,8);await more.ctx.loadMore(more.s);assert.equal(more.s.items.length,16);
  console.log("Passed IMDb threshold, conflicting TMDB ratings, unrated, Any, quota and pagination");
})().catch(e=>{console.error(e);process.exit(1)});
