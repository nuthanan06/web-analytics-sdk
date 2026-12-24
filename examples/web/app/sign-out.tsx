"use client";

import { useRouter } from "next/navigation";
import { reset } from "web-analytics-sdk";
import { signOut } from "../lib/session";

export function SignOut() {
  const router = useRouter();
  return (
    <button
      type="button"
      onClick={() => {
        signOut();
        reset(); // forgets the user and starts a new session; earlier events keep their user
        router.push("/login");
      }}
    >
      Sign out
    </button>
  );
}
