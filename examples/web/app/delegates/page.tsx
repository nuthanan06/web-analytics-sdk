"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { track } from "web-analytics-sdk";
import { api } from "../../lib/session";

interface Delegate {
  id: string;
  country: string;
  committee: string;
}

export default function Delegates() {
  const [exported, setExported] = useState<number | null>(null);
  const delegates = useQuery({
    queryKey: ["delegates"],
    queryFn: async (): Promise<Delegate[]> => {
      const response = await api("/api/delegates");
      if (!response.ok) throw new Error(`status ${response.status}`);
      return (await response.json()) as Delegate[];
    },
  });

  async function exportCsv() {
    track("csv_export_clicked", { row_count: delegates.data?.length ?? 0 });
    const response = await api("/api/export", { method: "POST" });
    if (response.ok) setExported(((await response.json()) as { row_count: number }).row_count);
  }

  if (delegates.isPending) return <p>Loading…</p>;
  if (delegates.isError) return <p role="alert">Sign in to see delegates.</p>;
  return (
    <main>
      <h1>Delegates</h1>
      <ul>
        {delegates.data.map((delegate) => (
          <li key={delegate.id}>
            {delegate.country} ({delegate.committee})
          </li>
        ))}
      </ul>
      <button data-analytics="export_csv" onClick={exportCsv}>
        Export CSV
      </button>
      {exported !== null && <p role="status">Exported {exported} rows.</p>}
    </main>
  );
}
