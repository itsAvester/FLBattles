// Isolated component tests: no network, actual Supabase, or browser credentials.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
function load(file, auth = {}) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const transpiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }, reportDiagnostics: true });
  assert.equal(transpiled.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  const state = [], routes = []; let cursor = 0;
  const jsx = (type, props) => ({type: typeof type === 'function' ? 'a' : type, props: props || {}});
  const exports = {};
  vm.runInNewContext(transpiled.outputText, { exports, require: name => {
    if (name === 'react/jsx-runtime') return {jsx, jsxs: jsx};
    if (name === 'react') return {useState: initial => { const i = cursor++; if (!(i in state)) state[i] = initial; return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value; }]; }};
    if (name === 'next/navigation') return {useRouter: () => ({push: route => routes.push(route)})};
    if (name === 'next/link') return () => {};
    if (name.includes('supabaseClient')) return {supabase: {auth}};
    if (name.endsWith('.css')) return {};
    throw Error(`Unexpected import ${name}`);
  }, window: { location: { origin: 'http://localhost:3000' } } });
  return {render: () => {cursor = 0; return exports.default();}, routes};
}
function nodes(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap(t => nodes(t, predicate));
  if (!tree || typeof tree !== 'object') return [];
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props.children, predicate)];
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join('');
  if (tree == null || typeof tree === 'boolean') return '';
  if (typeof tree !== 'object') return String(tree);
  return text(tree.props.children);
}
const one = (tree, predicate) => {const a = nodes(tree, predicate); assert.equal(a.length, 1); return a[0];};
const button = (tree, label) => one(tree, n => n.type === 'button' && text(n) === label);
const field = (tree, type) => one(tree, n => n.type === 'input' && n.props.type === type);
const change = (node, value) => node.props.onChange({target:{value, checked: value}});
const submit = tree => one(tree, n => n.type === 'form').props.onSubmit({preventDefault(){}});
async function run() {
 const calls = [];
 const login = load('app/login/page.tsx', {
   signInWithPassword: async payload => {calls.push(['login',payload]); return {error:null};},
   signUp: async payload => {calls.push(['signup',payload]); return {data:{session:null},error:null};},
   resetPasswordForEmail: async (...args) => {calls.push(['reset',...args]); return {error:null};}
 });
 let tree = login.render(); change(field(tree,'email'),'test@example.invalid'); change(field(tree,'password'),'example-password');
 await submit(login.render()); assert.equal(calls[0][0],'login'); assert.equal(login.routes[0],'/profile'); console.log('PASS existing password login and profile redirect');
 button(login.render(),'Sign up').props.onClick(); tree=login.render(); assert.equal(one(tree,n=>n.type==='button'&&n.props.type==='submit').props.disabled,true); await submit(tree); assert.equal(calls.length,1); console.log('PASS unchecked legal acceptance blocks signup');
 change(field(login.render(),'checkbox'),true); await submit(login.render()); const legal=calls[1][1].options.data.flb_legal_acceptance; assert.equal(calls[1][0],'signup'); assert.equal(legal.accepted,true); assert.equal(legal.ageConfirmed,true); for(const v of ['termsVersion','privacyVersion','copyrightPolicyVersion','battleRulesVersion']) assert.ok(legal[v]); assert.equal(login.routes.length,1); assert.match(text(login.render()),/Check your email/); console.log('PASS signup metadata and email-confirmation flow');
 button(login.render(),'Log in').props.onClick(); button(login.render(),'Forgot password?').props.onClick(); tree=login.render(); assert.equal(nodes(tree,n=>n.type==='input'&&n.props.type==='password').length,0); await submit(tree); assert.equal(calls[2][0],'reset'); assert.equal(calls[2][2].redirectTo,'http://localhost:3000/change-password'); console.log('PASS password reset flow and existing callback');
 const failing=load('app/login/page.tsx',{signInWithPassword:async()=>({error:{message:'Invalid credentials'}})}); await submit(failing.render()); assert.equal(text(one(failing.render(),n=>n.props.role==='alert')),'Invalid credentials'); console.log('PASS login error feedback');
 const faq=load('app/faq/page.tsx'); tree=faq.render(); assert.equal(nodes(tree,n=>n.type==='details').length,6); assert.match(text(tree),/From scratch/); console.log('PASS custom FAQ, including from scratch');
 const ranked=one(tree,n=>n.type==='button'&&text(n).startsWith('Ranked & ratings')); ranked.props.onClick(); assert.match(text(faq.render()),/Ruby \(600\+\)/); console.log('PASS FAQ category navigation');
 change(field(faq.render(),'search'),'forgot my password'); tree=faq.render(); assert.equal(nodes(tree,n=>n.type==='details').length,1); assert.match(text(tree),/password reset link/); console.log('PASS global FAQ search');
 change(field(tree,'search'),'no-result-unique-123'); tree=faq.render(); assert.match(text(tree),/No matching questions/); button(tree,'Show all questions').props.onClick(); assert.equal(nodes(faq.render(),n=>n.type==='details').length,24); console.log('PASS empty result and reset');
}
if(require.main===module) run().catch(error=>{console.error(error);process.exitCode=1;});
module.exports={load,nodes,text,button,field,change};
