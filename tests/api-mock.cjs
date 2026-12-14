// Run with the project's installed TypeScript: node tests/api-mock.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const uid = 'a0000000-0000-4000-8000-000000000001';
const bid = 'b0000000-0000-4000-8000-000000000001';
const ready = {state:'ready', filename:'test.wav', url:'https://example.invalid/test.wav'};
const next = {NextResponse:{json:(body,init)=>({body,status:init.status,headers:init.headers})}};
function load(file, deps) {
 const code = ts.transpileModule(fs.readFileSync(path.join(root,file),'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020},reportDiagnostics:true});
 assert.equal(code.diagnostics.filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
 const mod={exports:{}}; new Function('require','module','exports',code.outputText)(name=>Object.hasOwn(deps,name)?deps[name]:require(name),mod,mod.exports); return mod.exports;
}
const request=(token, battle=bid)=>({headers:new Headers(token?{Authorization:token}:{}),nextUrl:new URL('https://example.invalid/api/random-sample?battleId='+battle)});
let count=0;
async function run(name, {token='Bearer valid',battle=bid,user={id:uid},authError=false,states=[ready],listError=false,expected=200,adminCalls=1,scans=0,rpcCalls=1}) {
 let ac=0,sc=0,rc=0;
 const admin={rpc:async(n,args)=>{assert.equal(n,'flb_v190_sample_gate');assert.equal(args.p_user_id,uid); assert.equal(args.p_lobby_id,bid);const state=states[rc++];if(state==='error')return {error:{message:'secret'},data:null};return {data:state,error:null};},storage:{from:(bucket)=>{assert.equal(bucket,'battle-samples');return {list:async()=>{sc++;return listError?{error:{message:'secret'}}:{data:[{id:'id',metadata:{},name:'test.wav'}],error:null};},getPublicUrl:()=>({data:{publicUrl:ready.url}})};}}};
 const route=load('app/api/random-sample/route.tsx',{'next/server':next,'@supabase/supabase-js':{createClient:()=>({auth:{getUser:async()=>({data:{user},error:authError?{}:null})}})},'../../../lib/supabaseAdmin':{createSupabaseAdmin:()=>{ac++;return admin;}}});
 const res=await route.POST(request(token,battle)); assert.equal(res.status,expected);assert.equal(ac,adminCalls);assert.equal(sc,scans);assert.equal(rc,rpcCalls);assert.equal(res.headers['Cache-Control'],'no-store');assert(!JSON.stringify(res.body).includes('secret'));assert.equal(route.GET,undefined);count++;console.log('PASS '+name);
}
(async()=>{
 process.env.NEXT_PUBLIC_SUPABASE_URL='https://example.invalid';process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY='test';
 await run('missing token',{token:'',expected:401,adminCalls:0,rpcCalls:0});
 await run('bad authorization scheme',{token:'Basic abc',expected:401,adminCalls:0,rpcCalls:0});
 await run('invalid lobby ID',{battle:'bad',expected:400,adminCalls:0,rpcCalls:0});
 await run('invalid token',{authError:true,expected:401,adminCalls:0,rpcCalls:0});
 await run('missing user',{user:null,expected:401,adminCalls:0,rpcCalls:0});
 await run('anonymous user',{user:{id:uid,is_anonymous:true},expected:401,adminCalls:0,rpcCalls:0});
 await run('nonmember or banned gate denies',{states:[{state:'denied'}],expected:403});
 await run('wrong phase or format gate denies',{states:[{state:'closed'}],expected:409});
 await run('existing sample avoids catalog',{});
 await run('RPC unavailable fails closed',{states:['error'],expected:503});
 await run('authorized assignment',{states:[{state:'needs_sample'},ready],scans:1,rpcCalls:2});
 await run('phase changes before write',{states:[{state:'needs_sample'},{state:'closed'}],expected:409,scans:1,rpcCalls:2});
 await run('membership changes before write',{states:[{state:'needs_sample'},{state:'denied'}],expected:403,scans:1,rpcCalls:2});
 await run('catalog failure',{states:[{state:'needs_sample'}],listError:true,expected:503,scans:1});
 const retired=load('app/api/create-profile/route.tsx',{'next/server':next});assert.equal((await retired.POST()).status,410);count++;console.log('PASS retired profile endpoint');
 console.log(`${count}/${count} mock tests passed`);
})().catch(e=>{console.error(e);process.exitCode=1;});
