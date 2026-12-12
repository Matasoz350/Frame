// One serialized, encrypted collection per account. The decryption key never leaves Frame.
const headers = {
  'Access-Control-Allow-Origin': 'https://matasoz350.github.io',
  'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-Match',
  'Cache-Control': 'no-store'
};
const reply = (status, data) => Response.json(data || {}, {status, headers});
export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname !== '/v1') return reply(404);
    if (req.method === 'OPTIONS') return reply(200);
    if (!['GET','PUT'].includes(req.method)) return reply(405);
    const auth = req.headers.get('Authorization') || '';
    if (!/^Bearer [a-f0-9]{64}$/.test(auth)) return reply(401);
    const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(auth));
    const id = env.PROFILES.idFromName(Array.from(new Uint8Array(hash)).join('-'));
    return env.PROFILES.get(id).fetch(req);
  }
};

export class Profile {
  constructor(ctx) {
    this.store = ctx.storage;
  }
  async fetch(req) {
    if (req.method === 'GET') {
      const row = await this.store.get('account');
      return row ? reply(200,row) : reply(404);
    }
    const size = Number(req.headers.get('Content-Length'));
    if (!size || size > 1000000) return reply(413);
    const data = await req.text();
    if (!/^[A-Za-z0-9+/]{40,}={0,2}$/.test(data)) return reply(400);
    const expected = Number(req.headers.get('If-Match'));
    const revision = await this.store.transaction(async tx => {
      const row = await tx.get('account');
      if ((row?.revision || 0) !== expected) return 0;
      await tx.put('account',{revision:expected+1,data});
      return expected+1;
    });
    return revision ? reply(200,{revision}) : reply(409);
  }
}
