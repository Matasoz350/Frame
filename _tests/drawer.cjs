const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const js = fs.readFileSync("frame-live.js","utf8");
const listen = {addEventListener(type, handler) { this[type] = handler; }};
const feed = {...listen,scrollTop:0};
const window = {...listen};
const storage = new Map();
let observe;
const media = {...listen,matches:true};
const state = new Set();
const attrs = {};
const toggle = {setAttribute(k,v) {attrs[k]=v},closest:()=>card};
const style = new Map();
const panel = {offsetWidth:300,getBoundingClientRect:()=>({left:state.has("wide-video") ? 700 : 400})};
const card = {offsetTop:0,clientWidth:700,isConnected:true,
  getBoundingClientRect:()=>({left:0}),
  querySelector:q=>q===".movie-info" ? panel : toggle,
  classList:{toggle:(k,v)=>v?state.add(k):state.delete(k),add:k=>state.add(k),remove:k=>state.delete(k)},
  style:{setProperty:(k,v)=>style.set(k,v),removeProperty:k=>style.delete(k)}
};
feed.classList = card.classList;
feed.querySelectorAll = () => [toggle];
function start() {
  const ctx = {feed,window,matchMedia:()=>media,cancelHold(){},cancelTap(){},
    read:(key,fallback)=>storage.get(key) ?? fallback,
    write:(key,value)=>storage.set(key,value),
    MutationObserver:class {constructor(callback){observe=callback} observe(){}}};
  vm.runInNewContext(js.slice(js.indexOf("  const widePhone"),js.indexOf("  const trailerCache")),ctx);
}
start();
function swipe(x,y,type="pointerup") {
  const start = {pointerId:1,isPrimary:true,button:0,target:{closest:()=>card},clientX:480,clientY:100,timeStamp:0};
  feed.pointerdown(start);
  const end = {...start,type,clientX:480+x,clientY:100+y,timeStamp:350};
  feed.pointermove(end);
  if (state.has("wide-drag")) assert(style.has("--drag-width"));
  window[type](end);
  assert(!style.size);
}
swipe(40,2);
assert(!state.size);
swipe(140,12);
assert(state.has("wide-video"));
assert.equal(attrs["aria-expanded"],"false");
let blocked=false;
feed.click({detail:1,preventDefault(){},stopImmediatePropagation(){blocked=true}});
assert(blocked);
swipe(-145,6);
assert(!state.size);
swipe(160,0,"pointercancel");
assert(!state.size);
swipe(0,125);
assert(!state.size);
swipe(180,0);
feed.scrollTop=25;
feed.scroll();
assert(state.has("wide-video"));
assert.equal(attrs["aria-expanded"],"false");
const appended = {};
observe([{addedNodes:[{querySelector:()=>({setAttribute:(k,v)=>appended[k]=v})}]}]);
assert.equal(appended["aria-label"],"Show movie details");
media.matches=false;
media.change();
feed.scrollTop=0;
swipe(-180,2);
assert(state.has("wide-video"));
media.matches=true;
media.change();
state.clear();
start();
assert(state.has("wide-video"));
swipe(-180,0,"pointercancel");
assert(state.has("wide-video"));
swipe(-180,0);
assert(!state.size);
assert.equal(storage.get("wide-video"),false);
start();
assert(!state.size);
feed.click({target:{closest:()=>toggle},detail:0});
assert(state.has("wide-video"));
feed.click({target:{closest:()=>toggle},detail:0});
assert(!state.size);
console.log("Passed slide, cancellation, scroll, new cards, rotation, restart, manual restore and toggle");
