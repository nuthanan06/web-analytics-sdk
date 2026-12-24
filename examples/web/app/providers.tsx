"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { identify, init } from "web-analytics-sdk";
import { instrumentQueries } from "web-analytics-sdk/tanstack-query";
import { signedInUser } from "../lib/session";

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      {/* Before the page, not in an effect of Providers: React runs a child's effects before its
          parent's, so the page would make its first requests before init(). */}
      <AnalyticsSetup queryClient={queryClient} />
      {children}
    </QueryClientProvider>
  );
}

function AnalyticsSetup({ queryClient }: { queryClient: QueryClient }) {
  useEffect(() => {
    // Runs twice in development (React Strict Mode); the SDK still sends one page_viewed.
    // If either is unset, the SDK warns once and does nothing, so the ! is safe.
    init({
      endpoint: process.env.NEXT_PUBLIC_ANALYTICS_ENDPOINT!,
      writeKey: process.env.NEXT_PUBLIC_ANALYTICS_WRITE_KEY!,
    });
    const user = signedInUser();
    if (user) identify(user);
    return instrumentQueries(queryClient);
  }, [queryClient]);

  return null;
}
