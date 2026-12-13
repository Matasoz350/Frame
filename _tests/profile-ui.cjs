const assert=require("node:assert/strict"),fs=require("node:fs"),vm=require("node:vm");
const src=fs.readFileSync("frame-live.js","utf8");
const part=(start,end)=>src.slice(src.indexOf(start),src.indexOf(end,src.indexOf(start)));
let bar,action,reduce=false,delay,done;
const timers=new Set();
function node(){
  return {effects:[],getAnimations(){return this.effects},animate(frames,opts){
    this.effects.push({frames,opts,cancel(){this.cancelled=true}});
  }};
}
const body={append(b){bar=b;b.parentElement=this}};
const ctx={
  document:{body,createElement:()=>({...node(),setAttribute(){},firstElementChild:node(),children:[{},{}],lastChild:{},remove(){bar=null}})},
  $:s=>s==="#watched-notice"?bar:null,filmDialog:{open:false},matchMedia:()=>({matches:reduce}),
  getComputedStyle:()=>({opacity:"1"}),setTimeout:(fn,ms)=>{delay=ms;timers.add(fn);return fn;},
  clearTimeout:id=>timers.delete(id),review:m=>action="rate"+m.id,toggleWatched:id=>action="undo"+id,isWatched:()=>true
};
vm.runInNewContext(part("  let noticeTimer;","  function review(m)"),ctx);
const show=id=>ctx.watchedNotice({id,title:"Film "+id});
show(1);const first=bar;show(2);show(3);
assert.equal(bar,first);assert.equal(delay,3000);assert.equal(timers.size,1);
assert.equal(bar.firstElementChild.textContent,"Watched · Film 3");
assert.equal(bar.effects.at(-1).frames.at(-1).opacity,0);
assert.match(bar.firstElementChild.effects.at(-1).frames[0].filter,/blur/);
bar.lastChild.onclick();assert.equal(action,"undo3");
reduce=true;show(4);show(5);assert.equal(bar.firstElementChild.effects.length,0);
bar.children[1].onclick();assert.equal(action,"rate5");show(6);
[...timers][0]();assert.equal(bar,null);
const q={value:""},save={},box={};
Object.assign(ctx,{panel:()=>({children:[q,save,box],classList:{add(){}},append(){}}),
  savedMovies:[1,2],watchedRecords:new Map(),historyList:()=>[],byId:ids=>ids.map(id=>({id,title:"Title "+id,poster:"/w780/test.jpg"})),ehtml:x=>x});
vm.runInNewContext(part("  function chooseTitles","  function profileExtras"),ctx);
ctx.chooseTitles([],null,ids=>done=ids);
assert.match(box.innerHTML,/img loading="lazy".*w342/);
box.onclick({target:{closest:()=>({dataset:{choose:"2"},setAttribute(){}})}});
q.value="Title 1";q.oninput();assert(!box.innerHTML.includes("Title 2"));
q.value="";q.oninput();assert.match(box.innerHTML,/aria-pressed="true" data-choose="2"/);
save.onclick();assert.equal(done.join(","),"2");
console.log("Passed rapid watched changes, timeout, reduced motion, latest Rate and Undo, poster picker selection and search");
