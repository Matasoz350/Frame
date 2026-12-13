const fs = require("node:fs");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const js = fs.readFileSync("frame-live.js","utf8");
const html = fs.readFileSync("index.html","utf8");
for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
assert(!/portrait-guard|orientation\.lock\(|portrait-primary/.test(html+js));
const nodes = {"#main":{}, ".sidebar":{}, "#filters":{hidden:false}};
const ctx = {$:id=>nodes[id]};
vm.runInNewContext(html.slice(html.indexOf("    function syncFilterFocus"),html.indexOf("    function restoreInteraction")),ctx);
ctx.syncFilterFocus();
assert(nodes["#main"].inert && nodes[".sidebar"].inert);
nodes["#filters"].hidden=true;
ctx.syncFilterFocus();
assert(!nodes["#main"].inert && !nodes[".sidebar"].inert);

let resize;
const state = {visibleIndex:4};
const cards = Array.from({length:9},(_,i)=>({
  matches:selector=>selector===".movie",get offsetTop(){return i*feed.clientHeight}
}));
const feed = {clientHeight:720,children:cards,scrollTo({top,behavior}){
  assert.equal(behavior,"instant");
  this.scrollTop=top;
}};
Object.assign(ctx, {feed,view:"feed",activeState:state,displayedState:state,
  window:{addEventListener(type,listener){resize=listener}},cancelAlignment(){},
  scheduleSeen(){},syncTrailer(){assert.equal(feed.scrollTop,feed.clientHeight*state.visibleIndex)}
});
vm.runInNewContext(js.slice(js.indexOf("  let lastFeedHeight"),js.indexOf("  /*\n   * House navigation")),ctx);
for (const height of [0,321,312,301]) {
  feed.clientHeight=height;
  resize();
}
assert.equal(feed.scrollTop,1204);
state.visibleIndex=5;
feed.clientHeight=720;
resize();
assert.equal(feed.scrollTop,3600);
assert.equal(feed.children[5],cards[5]);
console.log("Passed rotation, landscape navigation, portrait return and filter interactions");
const button = {};
const summary = {dataset:{},getClientRects:()=>[{}],querySelectorAll:()=>[button]};
const card = {isConnected:true,querySelector:()=>summary};
let opened;
Object.assign(ctx, {
  filmExtras:new Map([[-1,{cast:[{id:7,name:"Example",profile_path:"/actor.jpg"}]}]]),
  escapeHTML:String,actorKey:p=>String(p.id),movieFromCredit:()=>({}),noteActor(){},
  showPerson:key=>{opened=key}
});
vm.runInNewContext(js.slice(js.indexOf("  function fillSummary"),js.indexOf("  function refreshRuntime")),ctx);
ctx.fillSummary(card,{id:-1,overview:"A film."});
assert.match(summary.innerHTML,/A film\./);
assert.match(summary.innerHTML,/Example/);
button.onclick();
assert.equal(opened,"7");
console.log("Passed landscape overview and actor navigation");

// Both landscape screenshots are from an 844 x 390 CSS pixel viewport.
// Verify that switching orientations preserves the portrait viewport settings.
const viewport = {content:"width=device-width, initial-scale=1, viewport-fit=cover"};
const original = viewport.content;
const orientation = {matches:true,addEventListener(type,fn){this.update=fn}};
vm.runInNewContext(html.slice(html.indexOf("    // Let WebKit"),html.indexOf("    // Frame restores")),{
  navigator:{userAgent:"iPhone"},document:{querySelector:()=>viewport},matchMedia:()=>orientation
});
assert.equal(viewport.content,original.replace("cover","contain"));
orientation.matches=false;
orientation.update();
assert.equal(viewport.content,original);
const rail=Number(js.match(/--rail:(\d+)px/)[1]);
assert(js.includes("max-width:calc(100% - var(--rail) - env(safe-area-inset-left) + env(safe-area-inset-right))"));
for (const [width,left,right] of [[844,47,47],[750,0,0],[932,59,59],[812,44,0],[667,0,0]]) {
  const available=width-left-right-rail;
  const expanded=available-rail-left+right;
  const center=left+rail+expanded/2;
  assert.equal(center,width/2);
  assert(expanded<=available);
  if(width===844) {
    const split=Math.min(available*.62,available-276);
    assert(split>696*.56 && split<expanded);
  }
}
console.log("Passed iPhone viewport restoration, split width and expanded center");
