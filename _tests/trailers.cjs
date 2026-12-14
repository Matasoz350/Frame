const vm=require("vm"),fs=require("fs"),assert=require("node:assert/strict");
const js=fs.readFileSync("frame-live.js","utf8");
const logic=js.slice(js.indexOf("  const AUTO_MS"),js.indexOf("  if (movies.length) render();"));
class Element {
  constructor(name){this.name=name;this.style={setProperty:(k,v)=>this.style[k]=v};this.dataset={};this.handlers={};this.children=[];this.isConnected=true;this.classList={add:n=>this.playing=n,remove:()=>{},toggle:(n,v)=>this[n]=v}}
  append(...els){for(const x of els){x.parent=this;this.children.push(x)}}
  before(el){this.parent.insertBefore(el,this)}
  insertBefore(el,ref){this.children.splice(this.children.indexOf(ref),0,el);el.parent=this}
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(e=>e!==this);this.isConnected=false}
  querySelector(name){return this.children.find(x=>x.name===name)}
  set innerHTML(t){this.html=t;if(t.includes("<span></span><i>")) this.append(new Element("span"),new Element("i"))}
  setAttribute(name,val){this[name]=val}
  contains(el){return el===this || this.children.includes(el)}
  matches(selector){return selector==="."+this.className}
  closest(selector){return this.matches(selector)||selector.split(",").includes(this.name)?this:this.parent?.closest(selector)}
  getBoundingClientRect(){return {width:375,left:0,top:0}}
  addEventListener(name,fn){(this.handlers[name]??=[]).push(fn)}
  emit(name,args={}){for(const fn of this.handlers[name]??[])fn({target:this,...args})}
}
const card1=new Element("article"),card2=new Element("article"),feed=new Element("feed"),head=new Element("head"),restart=new Element("button"),dlg=new Element("dlg");
const nodes={"#details-content":{replaceChildren(){}},"#film-play": new Element("button"),"#restart-button":restart,"#portrait-guard":{hidden:true},"#filters":{hidden:true},"#details-dialog":dlg};
head.append(restart);feed.append(card1,card2);feed.scrollTop=0;feed.clientHeight=700;card1.dataset.id="1";card2.dataset.id="2";card1.className=card2.className="movie";
let now=0,key=0,tasks=new Map(),storage={},players=[],blockAudio=false,blockAll=false,keys=["a"],latency=0;
function timer(fn,ms,repeat=false){tasks.set(++key,{fn,ms,at:now+ms,repeat});return key}
async function advance(ms){
 const limit=now+ms;
 for(let k=0;k<2000;k++){
  await new Promise(resolve=>setImmediate(resolve));
  const pending=[...tasks].filter(([i,t])=>t.at<=limit).sort((a,b)=>a[1].at-b[1].at);
  if(!pending.length){now=limit;return}
  let [i,t]=pending[0];now=t.at;if(t.repeat)t.at+=t.ms;else tasks.delete(i);
  t.fn();
 }
 throw Error("Runaway callbacks")
}
const document=new Element("document"),window=new Element("window");
document.createElement=n=>new Element(n);
class Player{
 constructor(el,opts){this.el=el;this.opts=opts;this.events=opts.events;this.state=-1;this.volume=100;players.push(this);queueMicrotask(()=>this.events.onReady({target:this}))}
 mute(){this.muted=true}unMute(){if(blockAudio){this.state=2;this.events.onAutoplayBlocked({target:this});return}this.muted=false}isMuted(){return this.muted}
 getVolume(){return this.volume}setVolume(v){this.volume=v}
 getPlayerState(){return this.state}
 playVideo(){if(blockAll || blockAudio&&!this.muted) return this.events.onAutoplayBlocked({target:this});this.state=1;this.events.onStateChange({target:this,data:1})}
 destroy(){this.destroyed=true}
}
const context={phoneTurning:false,detailsVersion:0,icon:()=>"",document,window,feed,view:"feed",style:{},location:{origin:"https://matasoz350.github.io"},$:s=>nodes[s],read:(k,d)=>storage[k]??d,write:(k,v)=>storage[k]=v,MutationObserver:class{observe(){}},bank:new Map([[1,{id:1}],[2,{id:2}]]),performance:{now:()=>now},setTimeout:timer,clearTimeout:i=>tasks.delete(i),setInterval:(fn,ms)=>timer(fn,ms,true),clearInterval:i=>tasks.delete(i),trailerKeys:async()=>latency?new Promise(r=>timer(()=>r(keys),latency)):keys,youtube:async()=>({Player}),toast:msg=>context.msg=msg};
context.navigator={userAgent:"iPhone"};vm.createContext(context);vm.runInContext(logic,context);
const sync=()=>context.syncTrailer(),sound=()=>head.children.find(x=>x!==restart),badge=(c=card1)=>c.children.find(x=>x.className==="trailer-countdown"),ring=()=>card1.children.find(x=>x.className==="trailer-hold"),pointer={target:card1,isPrimary:true,button:0,clientX:110,clientY:280};
const vmPlayers=[];
let mode="ok";
class VimeoPlayer{
 constructor(frame){this.frame=frame;this.handlers={};vmPlayers.push(this)}
 on(name,cb){this.handlers[name]=cb}
 ready(){return mode==="hang"?new Promise(()=>{}):Promise.resolve()}
 async setMuted(value){this.muted=value}
 async play(){if(mode==="low")throw {name:"NotAllowedError"};if(mode==="blocked")throw Error("private");this.handlers.playing()}
 async destroy(){this.destroyed=true}
}
window.Vimeo={Player:VimeoPlayer};
(async()=>{
 const loader=js.slice(js.indexOf("  const trailerCache"),js.indexOf("  let apiReady;"));
 const resolve=vm.runInNewContext(loader+';trailerKeys',{fullMovie:async m=>m,fetch:async()=>({ok:true,json:async()=>({meta:{trailers:[{type:"Trailer",source:"abc12345678"}]}})}),AbortSignal});
 keys=await resolve({imdbId:"tt0816692"});
 assert.equal(keys.join(","),"abc12345678");
 const vimeo={site:"Vimeo",key:"1234567",type:"Trailer"};
 const yt={site:"YouTube",key:"xyz12345678",type:"Trailer"};
 assert.equal((await resolve({imdbId:"tt12345",trailerVideos:[vimeo]})).join(","),"abc12345678");
 assert.equal((await resolve({trailerVideos:[vimeo,yt]})).join(","),"xyz12345678");
 sync();await advance(5100);assert.equal(players[0].state,1);assert.equal(vmPlayers.length,0);
 window.emit("pagehide");dlg.open=true;
 const host=new Element("div");await context.showDetailTrailer({id:3},host);
 nodes["#film-play"].onclick();await advance(10);
 assert(!host.hidden);assert.equal(players[1].opts.videoId,"abc12345678");assert.equal(vmPlayers.length,0);
 window.emit("pagehide");dlg.open=false;
 keys=await resolve({trailerVideos:[vimeo]});
 assert.equal(keys.join(","),"vimeo:1234567");
 window.emit("pageshow");await advance(5100);assert(!badge());
 assert(vmPlayers[0].frame.src.includes("1234567"));sound().onclick();assert(!vmPlayers[0].muted);
 vmPlayers[0].handlers.error();await advance(5);assert(vmPlayers[0].destroyed);assert(!sound());
 window.emit("pagehide");mode="hang";window.emit("pageshow");await advance(12000);
 assert(vmPlayers[1].destroyed);
 window.emit("pagehide");window.emit("pageshow");await advance(5100);feed.scrollTop=700;feed.emit("scroll");
 vmPlayers[2].handlers.error();await advance(5);assert.equal(players.length,2);
 window.emit("pagehide");assert.equal(tasks.size,0);
 const prompt=card=>card.children.find(c=>c.className==="trailer-prompt")?.children[0];
 window.framePlayback={auto:false,saver:false,seconds:8};
 keys=["abc12345678"];
 window.emit("pageshow");await advance(9100);assert.equal(players.length,2);assert(prompt(card2));
 window.emit("pagehide");window.framePlayback.auto=true;window.framePlayback.saver=true;
 window.emit("pageshow");await advance(9100);assert.equal(players.length,2);assert(prompt(card2));
 window.emit("pagehide");window.framePlayback.saver=false;
 window.emit("pageshow");await advance(4500);assert.equal(players.length,2);
 await advance(3600);assert.equal(players.at(-1).state,1);assert.equal(players.length,3);
 window.emit("pagehide");
 assert(!prompt(card2));
 blockAll=true;
 window.emit("pageshow");await advance(8400);
 const waiting=players.at(-1),button=prompt(card2);
 assert(button);assert.equal(button["aria-label"],"Play trailer");assert(sound().hidden);
 assert(!badge(card2));
 blockAll=false;
 button.onclick({stopPropagation(){}});
 assert.equal(players.at(-1),waiting);assert.equal(waiting.state,1);assert(!prompt(card2));
 assert(!sound().hidden);
 window.emit("pagehide");blockAll=true;
 window.emit("pageshow");await advance(8400);
 const stale=prompt(card2);
 assert(stale);feed.scrollTop=0;feed.emit("scroll");assert(!prompt(card2));
 blockAll=false;stale.onclick({stopPropagation(){}});await advance(8200);
 assert.equal(players.at(-1).state,1);assert(!prompt(card1));
 window.emit("pagehide");
 mode="low";keys=["vimeo:1234567"];
 window.emit("pageshow");await advance(8200);assert(prompt(card1));
 mode="ok";prompt(card1).onclick({stopPropagation(){}});await advance(5);assert(!prompt(card1));
 window.emit("pagehide");assert.equal(tasks.size,0);
 console.log("Passed manual playback, blocked autoplay recovery, data saver and stale tap cleanup");
 console.log("Passed YouTube priority in feed and details, Vimeo-only playback, mute, errors, timeout and swipe");
})().catch(e=>{console.error(e);process.exit(1)});
