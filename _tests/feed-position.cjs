const assert = require("node:assert/strict");
const vm = require("node:vm");
const js = require("node:fs").readFileSync("frame-live.js","utf8");
const part = (a,b) => js.slice(js.indexOf(a),js.indexOf(b,js.indexOf(a)));
const events = {};
const listen = (type,fn) => events[type] = fn;
let next;
const feed = {
  scrollTop:170, clientHeight:950, style:{scrollBehavior:"smooth"},
  scrollTo({top,behavior}) { assert.equal(behavior,"instant"); this.scrollTop=top; },
  querySelector(selector) { return selector===".live-end" ? this.footer : this.children[1]; },
  set innerHTML(markup) {
    this.footer = {};
    this.children = Array.from(markup.matchAll(/movie/g),(_,i)=>({
      offsetTop:i*this.clientHeight, parentElement:this, classList:{contains:name=>name==="movie"}
    }));
  }
};
const state = {items:[1,2],anchor:null};
const ctx = {
  feed, view:"feed", document:{addEventListener:listen}, window:{addEventListener:listen},
  requestAnimationFrame(fn){next=fn;return 1},cancelAnimationFrame(){next=null},
  activeState:state,displayedState:state,renderedCount:0,
  rememberPosition(){},watchTiles(){},scheduleSeen(){},movieCard:()=>"movie",endMarkup:()=>"footer"
};
vm.runInNewContext(part("  let alignmentFrame","  function updateEnd")+
  part("  function publishMovies","  async function checkCandidates"),ctx);
ctx.publishMovies(state);
assert.equal(feed.scrollTop,0);
feed.scrollTop=170;
next();
assert.equal(feed.scrollTop,0);
feed.scrollTop=900;
events.pageshow();
next();
assert.equal(feed.scrollTop,950);
feed.scrollTop=300;
events.visibilitychange();
events.wheel();
assert.equal(next,null);
assert.equal(feed.scrollTop,300);
state.items.push(3);
ctx.publishMovies(state);
assert.equal(feed.footer.outerHTML,"moviefooter");
assert.equal(feed.scrollTop,300);
state.anchor=2;
ctx.paint(state);
assert.equal(feed.scrollTop,950);
assert.equal(feed.style.scrollBehavior,"smooth");
console.log("Passed initial batch, restored offsets, wheel cancellation, pagination and anchor");
