import Link from "next/link";

export default function Home() {
  return (
    <main className="page">
      <section className="hero">
        <h1>Say hello to someone you haven&apos;t met.</h1>
        <p>Sign in with Google, press Start, and get paired with a random person for a video chat. Skip whenever you like.</p>
        <Link className="btn" href="/chat">Start chatting</Link>
        <p className="note">You must be 18 or older. Be kind: you can report or block anyone, and reports lead to bans.</p>
      </section>
    </main>
  );
}
