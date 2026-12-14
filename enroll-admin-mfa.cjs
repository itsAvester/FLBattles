// Local-only FLBattles administrator enrollment. Never deploy this script.
// Run from project root: node --env-file=.env.local .\enroll-admin-mfa.cjs
const { createClient } = require('@supabase/supabase-js');
const { createInterface } = require('node:readline/promises');
const { Writable } = require('node:stream');

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key || !process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Use an interactive local terminal and your staging .env.local public client settings.');
  }
  if (key.startsWith('sb_secret_')) throw new Error('Use a public client key only.');
  if (!key.startsWith('sb_publishable_')) {
    let claims;
    try { claims = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()); } catch {}
    if (claims?.role !== 'anon') throw new Error('Use an anon or publishable key only.');
  }
  let muted = false;
  const output = new Writable({ write(chunk, encoding, cb) { if (!muted) process.stdout.write(chunk); cb(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  rl.on('SIGINT', () => { process.stdout.write('\nCancelled.\n'); process.exit(130); });
  async function ask(label, hide = false) {
    process.stdout.write(label);
    muted = hide;
    try { return await rl.question(''); }
    finally { muted = false; if (hide) process.stdout.write('\n'); }
  }
  const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  let signedIn = false;
  try {
    console.log('Target Supabase URL:', url);
    console.log('Use only a dedicated administrator account in your staging project.');
    if ((await ask('Confirm this is your intended staging project (type YES): ')).trim() !== 'YES') return;
    const email = (await ask('Administrator email: ')).trim();
    const password = await ask('Administrator password (hidden): ', true);
    const { data: login, error: loginError } = await client.auth.signInWithPassword({ email, password });
    if (loginError || !login.user || !login.session) throw new Error('Sign-in failed. Confirm credentials and email confirmation.');
    signedIn = true;
    const { data: factors, error: listError } = await client.auth.mfa.listFactors();
    if (listError || !factors) throw new Error('Unable to list authenticator factors.');
    const verified = factors.totp.filter(f => f.status === 'verified');
    if (verified.length > 1) throw new Error('More than one verified TOTP factor exists. Review existing factors; this script will not delete any.');
    let factorId = verified[0]?.id;
    if (!factorId) {
      if (factors.all.some(f => f.factor_type === 'totp' && f.status !== 'verified')) throw new Error('An unfinished TOTP enrollment exists. Review it in Supabase Authentication before retrying.');
      const { data: enrollment, error: enrollError } = await client.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'FLBattles moderation' });
      if (enrollError || !enrollment?.totp?.secret) throw new Error('Enrollment failed. Check that TOTP enrollment is enabled.');
      factorId = enrollment.id;
      console.log('\nIn your authenticator app, manually add a time-based account named FLBattles moderation.');
      console.log('Private setup key (do not share, record, or screenshot):');
      console.log(enrollment.totp.secret);
    } else console.log('Using your existing verified TOTP authenticator.');
    const code = (await ask('Current six-digit authenticator code (hidden): ', true)).trim();
    if (!/^\d{6}$/.test(code)) throw new Error('Invalid code format.');
    const { error: verifyError } = await client.auth.mfa.challengeAndVerify({ factorId, code });
    if (verifyError) throw new Error('Verification failed. Check authenticator time and factor status.');
    const { data: assurance, error: assuranceError } = await client.auth.mfa.getAuthenticatorAssuranceLevel();
    if (assuranceError || assurance?.currentLevel !== 'aal2') throw new Error('Could not confirm AAL2.');
    console.log('\nVerified. Copy this line into your LOCAL .env.local:');
    console.log(`FLB_MODERATOR_FACTORS=${login.user.id}:${factorId}`);
    console.log('Close the terminal to remove the setup key from view. Sign into the website separately.');
  } finally {
    rl.close();
    if (signedIn) await client.auth.signOut({ scope: 'local' }).catch(() => {});
  }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
