"use client";

import { useState } from "react";
import { api } from "../../lib/session";

export default function Reports() {
  const [status, setStatus] = useState<string | null>(null);

  async function load() {
    // The API always fails this one: the browser SDK sends api_request_failed with
    // endpoint /api/reports/:id, and the backend sends report_generation_failed.
    const response = await api("/api/reports/42");
    setStatus(response.ok ? "Loaded." : `The report failed (${response.status}).`);
  }

  return (
    <main>
      <h1>Reports</h1>
      <button onClick={load}>Load report 42</button>
      {status && <p role="status">{status}</p>}
    </main>
  );
}
