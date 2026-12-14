// No DB or network. Exercise the actual sample effect with mocked state setters and Auth.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'app/components/BattleLobby.tsx'), 'utf8');
const page = fs.readFileSync(path.join(root, 'app/battles/page.tsx'), 'utf8');
const sql = fs.readFileSync(path.join(root, 'sql/05-custom-from-scratch.sql'), 'utf8');
const start = src.indexOf('  // When match has started, load the battle sample.');
const end = src.indexOf('  // ───────────────── UNIVERSAL / DEBUG TIMER', start);
assert(start >= 0 && end > start);
const effect = ts.transpileModule(src.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const origin = 'https://example.invalid/storage/v1/object/public/';
const tick = () => new Promise(r => setImmediate(r));
async function simulate(source, options={}) {
  const state = {sampleName:'old', sampleUrl:'old', sampleLoading:true, sampleError:'old', sampleDownloadError:'old'};
  let fetches=0, sessions=0, cleanup;
  const lobby = {mode:source==='ranked'?'ranked':'custom', sample_source:source==='ranked'?'random':source, status:'in_progress', battle_started_at:'2026-12-13T19:00:00Z', ...options.lobby};
  const scope = { URL, AbortController, battleId:'test', lobby, isScratchBattle:lobby.mode==='custom'&&lobby.sample_source==='none', matchStarted:true, debugStartTime:null,
    useEffect:f=>{cleanup=f();}, supabase:{auth:{getSession:async()=>{sessions++; if(options.delayAuth) await options.delayAuth;return {data:{session:{access_token:'test'}},error:null};}},storage:{from:bucket=>({getPublicUrl:key=>({data:{publicUrl:origin+bucket+'/'+key}})})}},
    fetch:async()=>{fetches++;return {ok:true,json:async()=>({filename:'sample.wav',url:origin+'battle-samples/sample.wav'})};}};
  for(const key of Object.keys(state)) scope['set'+key[0].toUpperCase()+key.slice(1)]=v=>{state[key]=v;};
  vm.runInNewContext(effect,scope);
  if(options.cancel) cleanup?.();
  await tick();await tick();
  return {state,fetches,sessions};
}
(async()=>{
 const scratch=await simulate('none');assert.equal(scratch.fetches,0);assert.equal(scratch.sessions,0);assert.deepEqual(scratch.state,{sampleName:null,sampleUrl:null,sampleLoading:false,sampleError:null,sampleDownloadError:null});console.log('PASS scratch clears sample state and never requests a sample');
 const random=await simulate('random');assert.equal(random.fetches,1);assert.equal(random.state.sampleName,'sample.wav');console.log('PASS random sample request works');
 const ranked=await simulate('ranked');assert.equal(ranked.fetches,1);console.log('PASS ranked still requests random sample');
 const uploaded=await simulate('host_upload',{lobby:{sample_name:'host.wav',sample_url:'custom-samples/user/host.wav'}});assert.equal(uploaded.fetches,0);assert.equal(uploaded.state.sampleUrl,origin+'battle-audio/custom-samples/user/host.wav');console.log('PASS host upload resolves existing secure object path');
 const missing=await simulate('host_upload');assert.equal(missing.fetches,0);assert.match(missing.state.sampleError,/missing/);console.log('PASS missing host upload does not fall back to random');
 const cancelled=await simulate('random',{cancel:true});assert.equal(cancelled.fetches,0);console.log('PASS cancelled sample request cannot continue after auth');
 assert(page.includes('p_sample_source: sampleSource'));assert(page.includes('setSampleSource("none"); setSampleFile(null)'));assert(page.includes('if (sampleSource === "host_upload")'));assert(sql.includes("sample_source = 'none' AND mode = 'custom' AND sample_name IS NULL AND sample_url IS NULL"));assert(sql.includes('perform public.flb_require_active_user();'));assert(sql.includes("SET search_path = ''"));assert(sql.includes('FROM PUBLIC, anon, authenticated'));console.log('PASS custom-only SQL and creation contract present');
 console.log('7 mock/static groups passed; no live SQL or network executed.');
})().catch(e=>{console.error(e);process.exitCode=1;});
