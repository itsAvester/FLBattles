// Static regression checks only; not an integration test.
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict'), ts=require('typescript');
const root=path.join(__dirname,'..'); const read=f=>fs.readFileSync(path.join(root,f),'utf8');
// The SQL files may remain in the extracted patch folder rather than the app.
// Optional first argument is the directory containing the two SQL files.
const sqlDir=process.argv[2] ? path.resolve(process.argv[2]) : path.join(root,'sql');
for(const name of ['01-access-and-gameplay.sql','02-verify-access.sql']){
 const file=path.join(sqlDir,name);
 if(!fs.existsSync(file)){
  console.error('Missing SQL test input: '+file);
  console.error('Copy the original V19.1 sql folder into the project or pass its absolute path as an argument. No SQL is executed.');
  process.exit(1);
 }
}
const sql=fs.readFileSync(path.join(sqlDir,'01-access-and-gameplay.sql'),'utf8'), verify=fs.readFileSync(path.join(sqlDir,'02-verify-access.sql'),'utf8');
const lobby=read('app/components/BattleLobby.tsx'); const tree=ts.createSourceFile('BattleLobby.tsx',lobby,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
const directWrites=[], rpc=[];
function visit(n){
 if(ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)){
  const prop=n.expression.name.text;
  if(['update','insert','upsert','delete'].includes(prop)){
   const text=n.expression.expression.getText(tree);const m=text.match(/\.from\(["']([^"']+)["']\)/);
   if(m&&['battle_lobbies','battle_lobby_players','battle_participants','battle_votes','battle_submissions','profiles','user_badges'].includes(m[1]))directWrites.push(m[1]+':'+prop);
  }
  if(prop==='rpc'&&n.arguments[0]&&ts.isStringLiteral(n.arguments[0]))rpc.push(n.arguments[0].text);
 }
 ts.forEachChild(n,visit);
}visit(tree);
assert.deepEqual(directWrites,[]);console.log('PASS no direct protected table writes in patched BattleLobby');
for(const f of ['advance_battle_lobbies','finalize_battle_if_ready','finalize_battle_results','finalize_battle','force_start_battle_lobby'])assert(!rpc.includes(f),f);
for(const f of ['flb_tick_lobby','flb_heartbeat','flb_submit_beat','leave_battle_lobby','submit_battle_vote'])assert(rpc.includes(f),f);
console.log('PASS scoped gameplay RPCs used instead of old global or privileged calls');
assert(sql.includes('REVOKE ALL ON FUNCTION public.advance_battle_lobbies() FROM PUBLIC, anon, authenticated;'));
assert(sql.includes("has_function_privilege('postgres','public.advance_battle_lobbies()','EXECUTE')"));
assert(sql.includes('CREATE OR REPLACE FUNCTION public.flb_submit_beat'));
assert(sql.includes('AS RESTRICTIVE FOR INSERT TO authenticated'));
assert(verify.includes('to_regprocedure(sig)::oid'));
console.log('PASS expected static SQL guards and metadata verification present');
for(const f of ['app/battles/page.tsx','app/components/BattleQueue.tsx'])assert(read(f).includes('sampleUrl: path'));
assert(!read('app/samples/submit/page.tsx').includes('status: "pending"'));
assert(read('app/components/RegisteredProducerCount.tsx').includes('.select("id", { count: "exact", head: true })'));
assert(!read('app/players/[id]/page.tsx').includes('.select("*")'));
console.log('PASS source contract updates for storage paths and column grants');
// A normal installed project contains package.json and package-lock.json.
// Their presence cannot prove whether a patch changed them; verify via Git diff.
console.log('4 static regression groups passed; SQL was not executed.');
console.log('Dependency files are not checked here; inspect Git diff and npm audit separately.');
