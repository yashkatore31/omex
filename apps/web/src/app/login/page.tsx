"use client";
import { createClient } from "@/lib/supabase/client";

export default function Login() {
  const signIn = () =>
    createClient().auth.signInWithOAuth({ provider: "google", options: { redirectTo: `${location.origin}/auth/callback` } });
  return (
    <main className="page">
      <section className="hero">
        <h1>Sign in to continue.</h1>
        <p>We use your Google account only to identify you and keep the community safe.</p>
        <button className="btn" onClick={signIn}>Continue with Google</button>
        <p className="note">By continuing you confirm you are 18 or older.</p>
      </section>
    </main>
  );
}
