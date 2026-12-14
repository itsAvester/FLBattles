"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import "../components/v21-support.css";
import { supabase } from "../../lib/supabaseClient";

type Mode = "login" | "signup" | "forgot";

const CURRENT_TERMS_VERSION = "terms-v1";
const CURRENT_PRIVACY_VERSION = "privacy-v1";
const CURRENT_COPYRIGHT_POLICY_VERSION = "copyright-policy-v1";
const CURRENT_BATTLE_RULES_VERSION = "battle-rules-v1";



export default function LoginPage() {
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [legalAccepted, setLegalAccepted] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const router = useRouter();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      if (mode === "forgot") {
        if (!email) {
          throw new Error("Please enter your email to reset your password.");
        }

        const redirectTo =
          typeof window !== "undefined"
            ? `${window.location.origin}/change-password`
            : undefined;

        const { error } = await supabase.auth.resetPasswordForEmail(email, {
          redirectTo,
        });

        if (error) throw error;

        setSuccessMsg(
          "If an account exists for that email, a password reset link has been sent."
        );
        return;
      }

      if (mode === "signup") {
        if (!legalAccepted) {
          throw new Error(
            "Please confirm your age and accept the Terms, Privacy Policy, Battle Rules, and Copyright Policy."
          );
        }

        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: {
            data: {
              flb_legal_acceptance: {
                accepted: true,
                ageConfirmed: true,
                termsVersion: CURRENT_TERMS_VERSION,
                privacyVersion: CURRENT_PRIVACY_VERSION,
                copyrightPolicyVersion: CURRENT_COPYRIGHT_POLICY_VERSION,
                battleRulesVersion: CURRENT_BATTLE_RULES_VERSION,
              },
            },
          },
        });
        if (error) throw error;
        if (!data.session) {
          setSuccessMsg("Check your email to confirm your account, then sign in.");
          return;
        }
      } else if (mode === "login") {
        const { error } = await supabase.auth.signInWithPassword({
          email,
          password,
        });

        if (error) throw error;
      }

      if (mode === "login" || mode === "signup") {
        router.push("/profile");
      }
    } catch (err: any) {
      setErrorMsg(err.message || "Something went wrong");
    } finally {
      setSubmitting(false);
    }
  };

  const switchMode = (nextMode: Mode) => {
    setMode(nextMode);
    setErrorMsg(null);
    setSuccessMsg(null);
    if (nextMode !== "signup") setLegalAccepted(false);
  };

  const isSignup = mode === "signup";
  const isForgot = mode === "forgot";
  const heading = isForgot ? "Reset your password" : isSignup ? "Create your account" : "Welcome back";

  return (
    <section className="fl-game-home fl-v21-page fl-v21-login" aria-labelledby="fl-auth-title">
      <div className="fl-v21-auth-shell">
        <header className="fl-v21-auth-header">
          <p className="fl-v21-kicker"><span aria-hidden="true" /> FLBattles · Free to play</p>
          <h1 id="fl-auth-title">{isForgot ? "Back in the game." : "Make beats. Battle friends."}</h1>
          <p>{isForgot ? "Get a secure reset link to recover your account." : "Host a custom lobby or climb the ranked leaderboard."}</p>
        </header>
        <div className="fl-v21-panel fl-v21-auth-panel">
          <div className="fl-v21-segments" role="group" aria-label="Account mode">
            <button type="button" aria-pressed={mode === "login"} disabled={submitting} onClick={() => switchMode("login")}>Log in</button>
            <button type="button" aria-pressed={isSignup} disabled={submitting} onClick={() => switchMode("signup")}>Sign up</button>
          </div>
          <div className="fl-v21-auth-body">
            <h2>{heading}</h2>
            <p className="fl-v21-description">{isForgot ? "We’ll email you a link to set a new password." : isSignup ? "Join the producer community for free." : "Sign in to your producer account."}</p>
            <form className="fl-v21-form" onSubmit={handleSubmit} aria-busy={submitting}>
              <label className="fl-v21-field" htmlFor="fl-auth-email">
                <span>Email</span>
                <input id="fl-auth-email" name="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" disabled={submitting} />
              </label>
              {!isForgot && (
                <div className="fl-v21-field">
                  <div className="fl-v21-field-top">
                    <label htmlFor="fl-auth-password">Password</label>
                    {mode === "login" && <button type="button" className="fl-v21-text-button" disabled={submitting} onClick={() => switchMode("forgot")}>Forgot password?</button>}
                  </div>
                  <input id="fl-auth-password" name="password" type="password" autoComplete={isSignup ? "new-password" : "current-password"} required value={password} onChange={(e) => setPassword(e.target.value)} placeholder={isSignup ? "Choose a password" : "Enter your password"} disabled={submitting} />
                </div>
              )}
              {isSignup && (
                <label className="auth-legal-check fl-v21-legal">
                  <input type="checkbox" checked={legalAccepted} onChange={(event) => setLegalAccepted(event.target.checked)} disabled={submitting} required />
                  <span>I am at least 13 years old and agree to the{" "}
                    <Link href="/legal/terms" target="_blank" rel="noopener noreferrer">Terms</Link>,{" "}
                    <Link href="/legal/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</Link>,{" "}
                    <Link href="/legal/battle-rules" target="_blank" rel="noopener noreferrer">Battle Rules</Link>, and{" "}
                    <Link href="/legal/copyright" target="_blank" rel="noopener noreferrer">Copyright Policy</Link>. I understand that I may only upload audio I created or have permission to use.</span>
                </label>
              )}
              {errorMsg && <p role="alert" className="fl-v21-message fl-v21-error">{errorMsg}</p>}
              {successMsg && <p role="status" className="fl-v21-message fl-v21-success">{successMsg}</p>}
              <button type="submit" className="btn-primary fl-v21-submit" disabled={submitting || (isSignup && !legalAccepted)}>
                {submitting ? isForgot ? "Sending reset link…" : isSignup ? "Creating account…" : "Logging in…" : isForgot ? "Send reset link" : isSignup ? "Create account" : "Log in"}
                {!submitting && <span aria-hidden="true">→</span>}
              </button>
              {isForgot && <button type="button" className="fl-v21-text-button fl-v21-back" disabled={submitting} onClick={() => switchMode("login")}>← Back to login</button>}
            </form>
          </div>
        </div>
        <div className="fl-v21-auth-footer"><Link href="/">← Home</Link><Link href="/faq">Need help?</Link></div>
      </div>
    </section>
  );
}
