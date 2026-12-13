const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const js = fs.readFileSync("frame-live.js","utf8");
const listen = {addEventListener(type, handler) { this[type] = handler; }};
const feed = {...listen,scrollTop:0};
const window = {...listen};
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
const ctx = {feed,window,matchMedia:()=>media,cancelHold(){},cancelTap(){},
  MutationObserver:class {observe(){}}};
vm.runInNewContext(js.slice(js.indexOf("  const widePhone"),js.indexOf("  const trailerCache")),ctx);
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
assert(!state.size);
assert.equal(attrs["aria-expanded"],"true");
feed.click({target:{closest:()=>toggle},detail:0});
assert(state.has("wide-video"));
media.matches=false;
media.change();
assert(!state.size);
feed.scrollTop=0;
swipe(180,2);
assert(!state.size);
console.log("Passed drag threshold, expansion, click suppression, swipe back, cancellation, scroll, toggle, rotation and portrait");
