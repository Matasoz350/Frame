// Username IDs and the original v1 code-based records use separate namespaces.
const headers = {
  'Access-Control-Allow-Origin': 'https://matasoz350.github.io',
  'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-Match, X-Frame-Salt',
  'Cache-Control': 'no-store'
};
const reply = (status, data) => Response.json(data || {}, {status, headers});
const digest = value => crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
const named = /^\/v2\/([a-f0-9]{64})(\/salt)?$/;
const validSalt = /^[a-f0-9]{32}$/;
export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if(path==="/" || path==="/health") {
      return reply(env.PROFILES?200:503,{service:"Frame profiles",version:2,configured:!!env.PROFILES});
    }
    const match = named.exec(path);
    if (!match && path !== '/v1') return reply(404);
    if (req.method === 'OPTIONS') return reply(200);
    if (!['GET','PUT'].includes(req.method)) return reply(405);
    const auth = req.headers.get('Authorization') || '';
    if (match?.[2]) {
      if (req.method !== 'GET') return reply(405);
    } else if (!/^Bearer [a-f0-9]{64}$/.test(auth)) return reply(401);
    const name = match ? 'username:'+match[1] : Array.from(new Uint8Array(await digest(auth))).join('-');
    return env.PROFILES.get(env.PROFILES.idFromName(name)).fetch(req);
  }
};

function matches(a,b) {
  let diff=0;
  for(let i=0;i<32;i++) diff |= a[i]^b[i];
  return diff===0;
}

export class Profile {
  constructor(ctx) { this.store=ctx.storage; }
  async fetch(req) {
    const match=named.exec(new URL(req.url).pathname);
    if (match?.[2]) {
      const login=await this.store.get('login');
      return login ? reply(200,{salt:login.salt}) : reply(404);
    }
    const write=req.method==='PUT';
    const expected=Number(req.headers.get('If-Match'));
    const create=write && expected===0;
    const salt=req.headers.get('X-Frame-Salt');
    const proof=match && new Uint8Array(await digest(req.headers.get('Authorization')));
    let data;
    if (write) {
      if (!req.headers.has('If-Match') || !Number.isSafeInteger(expected) || expected<0) return reply(400);
      if (match && create && !validSalt.test(salt)) return reply(400);
      const size=Number(req.headers.get('Content-Length'));
      if (size>1000000) return reply(413);
      if (!req.body) return reply(400);
      // Some HTTP transports omit Content-Length. Enforce the limit on the stream.
      const reader=req.body.getReader();
      const decoder=new TextDecoder();
      let length=0;
      data="";
      while(true) {
        const {done,value}=await reader.read();
        if(done) break;
        length+=value.byteLength;
        if(length>1000000) { await reader.cancel(); return reply(413); }
        data+=decoder.decode(value,{stream:true});
      }
      data+=decoder.decode();
      if (!/^[A-Za-z0-9+/]{40,}={0,2}$/.test(data)) return reply(400);
    }
    const result=await this.store.transaction(async tx=>{
      if(match) {
        const login=await tx.get('login');
        if(create) {
          if(login) return [409];
          await tx.put('login',{proof,salt});
        } else {
          if(!login) return [401];
          const now=Date.now();
          const recent=login.until>now;
          if(recent && login.failures>=8) return [429];
          if(!matches(proof,login.proof)) {
            await tx.put('login',{...login,until:recent?login.until:now+60000,failures:recent?login.failures+1:1});
            return [401];
          }
          if(login.failures) await tx.put('login',{salt:login.salt,proof});
        }
      }
      const row=await tx.get('account');
      if(!write) return row?[200,row]:[404];
      if((row?.revision||0)!==expected) return [409];
      const revision=expected+1;
      await tx.put('account',{revision,data});
      return [200,{revision}];
    });
    return reply(...result);
  }
}
