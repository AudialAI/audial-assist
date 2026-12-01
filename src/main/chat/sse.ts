// Reads a server-sent-events body: only the `data:` lines matter to OpenCode, each holding one JSON event.
/** Calls onData for each parsable data line. Resolves when the stream ends or is aborted; lines that are not JSON are skipped. */
export async function readSse(res: Response, onData: (json: any) => void, signal: AbortSignal): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const stop = () => { reader.cancel().catch(() => {}); };
  if (signal.aborted) { stop(); return; }
  signal.addEventListener("abort", stop, { once: true });
  const decoder = new TextDecoder();
  let tail = "";
  const line = (l: string) => {
    if (!l.startsWith("data:")) return;
    let json: unknown;
    try { json = JSON.parse(l.slice(5).trim()); } catch { return; }
    onData(json);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      tail += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = tail.indexOf("\n")) >= 0) {
        line(tail.slice(0, i).replace(/\r$/, ""));
        tail = tail.slice(i + 1);
      }
    }
  } catch {
    // an aborted or dropped connection just ends the read
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
