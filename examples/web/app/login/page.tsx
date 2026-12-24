"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { identify } from "web-analytics-sdk";
import { api, signIn } from "../../lib/session";

export default function Login() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const response = await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: form.get("username"), password: form.get("password") }),
    });
    if (!response.ok) {
      setError("Wrong username or password.");
      return;
    }
    const { user_id } = (await response.json()) as { user_id: string };
    signIn(user_id);
    identify(user_id); // the app's own ID, never the username or an email
    router.push("/delegates");
  }

  return (
    <main>
      <h1>Sign in</h1>
      <p>Try ada or grace, with the password demo.</p>
      <form onSubmit={submit} style={{ display: "grid", gap: "0.5rem", maxWidth: 240 }}>
        <input name="username" placeholder="Username" aria-label="Username" />
        <input name="password" type="password" placeholder="Password" aria-label="Password" />
        <button type="submit">Sign in</button>
        {error && <p role="alert">{error}</p>}
      </form>
    </main>
  );
}
