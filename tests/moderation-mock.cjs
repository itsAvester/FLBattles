// Local mock regression tests. Requires project's installed TypeScript; no real Supabase calls.
const ts = require('typescript');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const base = path.join(__dirname, '..');
const actor = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', factor = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', target = 'cccccccc-cccc-cccc-cccc-cccccccccccc', session = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const origin = 'https://example.test', url = 'https://example.supabase.co';
Object.assign(process.env, { FLB_MODERATION_ENABLED:'true', NEXT_PUBLIC_SUPABASE_URL:url, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:'public-test', SUPABASE_MODERATION_SECRET_KEY:'secret-test', FLB_MODERATOR_FACTORS:actor+':'+factor, FLB_MODERATION_ORIGINS:origin, FLB_PROTECTED_IDS:'' });
let scenario, writes, audits, privileged, calls, completions;
const reset = () => { scenario={ user:actor, aal:'aal2', gate:'ok', writeGate:'ok' }; writes=0; audits=0; privileged=0; calls=0; completions=0; };
const fake = { createClient:(_,key)=> {
  if(key==='public-test') return {auth:{getUser:async()=>({data:{user:scenario.user?{id:scenario.user,is_anonymous:false}:null},error:scenario.invalidToken?{}:null}), getClaims:async()=>({data:{claims:{sub:scenario.user,role:'authenticated',is_anonymous:false,iss:url+'/auth/v1',aud:'authenticated',exp:Date.now()/1000+100,session_id:session,aal:scenario.aal,amr:[{method:'totp',timestamp:Math.floor(Date.now()/1000)}],...scenario.claims}},error:null})}};
  privileged++;
  return {rpc:async(_,args)=>{calls++;return {data:args.p_write?scenario.writeGate:scenario.gate,error:scenario.gateError?{}:null}}, auth:{admin:{getUserById:async id=>({data:{user:{id}},error:null}),updateUserById:async(_id,attrs)=>{writes++;return {data:{user:scenario.changedUser ?? (attrs.ban_duration==='none'?{id:target}:{id:target,banned_until:'2099-01-01'})},error:scenario.authError?{}:null}}}}, from:()=>({insert:()=>{audits++;return {select:()=>({single:async()=>({data:scenario.auditError?null:{id:'audit'},error:scenario.auditError?{}:null})})}},update:()=>({eq:()=>({eq:async()=>{completions++;return {error:null}}})})})};
}};
function transpile(file) { const r=ts.transpileModule(fs.readFileSync(file,'utf8'),{fileName:file,reportDiagnostics:true,compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}); assert.deepEqual(r.diagnostics.filter(d=>d.category===ts.DiagnosticCategory.Error),[]); return r.outputText; }
transpile(path.join(base,'app/admin/moderation/page.tsx'));
const src=transpile(path.join(base,'app/api/admin/moderation/route.ts'));
const mod={exports:{}};
new Function('require','module','exports',src)(id=>id==='@supabase/supabase-js'?fake:id==='next/server'?{NextResponse:{json:(b,o)=>new Response(JSON.stringify(b),o)}}:require(id),mod,mod.exports);
const change={op:'change',id:target,duration:'24h',reason:'Test reason'};
async function send(body=change,headers={}) {return mod.exports.POST(new Request(origin+'/api/admin/moderation',{method:'POST',headers:{origin,authorization:'Bearer abc.def.ghi','content-type':'application/json',...headers},body:typeof body==='string'?body:JSON.stringify(body)}));}
async function test(name, setup, status, expectedWrites=0, expectedPrivileged) {reset();const res=await setup();assert.equal(res.status,status,name);assert.equal(writes,expectedWrites,name);if(expectedPrivileged!==undefined)assert.equal(privileged,expectedPrivileged,name);assert.match(res.headers.get('cache-control'),/no-store/);console.log('PASS',name);}
(async()=>{
await test('disabled',async()=>{process.env.FLB_MODERATION_ENABLED='false';try{return await send()}finally{process.env.FLB_MODERATION_ENABLED='true'}},404,0,0);
await test('no moderation secret',async()=>{const old=process.env.SUPABASE_MODERATION_SECRET_KEY;delete process.env.SUPABASE_MODERATION_SECRET_KEY;try{return await send()}finally{process.env.SUPABASE_MODERATION_SECRET_KEY=old}},503,0,0);
await test('refuse public game origin config',async()=>{process.env.FLB_MODERATION_ORIGINS='https://flbattles.com';try{return await send(change,{origin:'https://flbattles.com'})}finally{process.env.FLB_MODERATION_ORIGINS=origin}},503,0,0);
await test('refuse reused gameplay key',async()=>{process.env.SUPABASE_SERVICE_ROLE_KEY=process.env.SUPABASE_MODERATION_SECRET_KEY;try{return await send()}finally{delete process.env.SUPABASE_SERVICE_ROLE_KEY}},503,0,0);
await test('missing token',()=>send(change,{authorization:''}),401,0,0);
await test('forged/invalid token',()=>{scenario.invalidToken=true;return send()},401,0,0);
await test('ordinary user',()=>{scenario.user=target;return send()},403,0,0);
await test('cross-origin',()=>send(change,{origin:'https://other.test'}),403,0,0);
await test('password-only',()=>{scenario.aal='aal1';return send()},403,0,0);
await test('wrong token audience',()=>{scenario.claims={aud:'anon'};return send()},401,0,0);
await test('wrong issuer',()=>{scenario.claims={iss:'https://other.test'};return send()},401,0,0);
await test('expired token',()=>{scenario.claims={exp:1};return send()},401,0,0);
await test('revoked session or wrong factor (DB mock)',()=>{scenario.gate='denied';return send()},403);
await test('DB check unavailable',()=>{scenario.gateError=true;return send()},503);
await test('invalid body',()=>send('[]'),400,0,0);
await test('oversized body',()=>send({...change,reason:'x'.repeat(4500)}),400,0,0);
await test('injected field',()=>send({...change,admin:true}),400,0,0);
await test('invalid duration',()=>send({...change,duration:'10000000h'}),400);
await test('protected account',()=>send({...change,id:actor}),403);
await test('rate limit (DB mock)',()=>{scenario.writeGate='limited';return send()},429);
await test('replayed MFA proof (DB mock)',()=>{scenario.writeGate='mfa';return send()},403);
await test('audit unavailable or pending',()=>{scenario.auditError=true;return send()},503);
await test('Auth uncertain after audit',()=>{scenario.authError=true;return send()},502,1);
await test('authorized change',()=>send(),200,1);
assert.equal(audits,1);assert.equal(calls,2);
assert.equal(completions,1);
await test('authorized unban with omitted timestamp',async()=>{const r=await send({...change,duration:'none'});assert.equal((await r.clone().json()).banned,false);return r},200,1);
assert.equal(completions,1);
await test('ban state absent after ban request',()=>{scenario.changedUser={id:target};return send()},502,1);
assert.equal(completions,0);
await test('malformed Auth timestamp',()=>{scenario.changedUser={banned_until:'invalid'};return send()},502,1);
assert.equal(completions,0);
await test('unexpected active ban after unban',()=>{scenario.changedUser={banned_until:'2099-01-01'};return send({...change,duration:'none'})},502,1);
assert.equal(completions,0);
console.log('28 mocked cases passed; SQL/live auth not exercised.');
})().catch(e=>{console.error(e);process.exitCode=1});
