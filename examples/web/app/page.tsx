export default function Home() {
  return (
    <main>
      <h1>Example app</h1>
      <p>
        Every page view, failed request and query here is sent by the browser SDK; sign-ins, exports
        and report failures are also sent by the FastAPI backend with the Python SDK. Watch them
        arrive at the stub collector&apos;s <code>/debug/events</code>.
      </p>
    </main>
  );
}
