import Link from "next/link";
import type { ReactNode } from "react";
import { Providers } from "./providers";
import { SignOut } from "./sign-out";

export const metadata = { title: "web-analytics-sdk example" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body
        style={{
          fontFamily: "system-ui, sans-serif",
          maxWidth: 640,
          margin: "2rem auto",
          padding: "0 1rem",
        }}
      >
        <nav style={{ display: "flex", gap: "1rem", marginBottom: "2rem" }}>
          <Link href="/">Home</Link>
          <Link href="/login">Sign in</Link>
          <Link href="/delegates">Delegates</Link>
          <Link href="/reports">Reports</Link>
          <SignOut />
        </nav>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
