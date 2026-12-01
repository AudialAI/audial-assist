// The agent's own interface, in xterm.js. Keystrokes go straight to the agent; quick actions paste text into it.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef } from "react";

export function TerminalPane() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const term = new Terminal({
      fontFamily: "Menlo, 'SF Mono', Monaco, monospace", fontSize: 12.5, cursorBlink: true, scrollback: 5000,
      allowProposedApi: true, macOptionIsMeta: true,
      theme: { background: "#0a0e15", foreground: "#e2e8f0", cursor: "#818cf8", selectionBackground: "#2e3566" }, // styles.css --code-bg, --text, --accent
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    const resize = () => {
      try { fit.fit(); window.audial.terminalResize(term.cols, term.rows); } catch { /* not laid out yet */ }
    };
    resize();
    // Output from before this pane existed comes from the replay; live chunks the replay already held are skipped.
    let seen = -1; // -1: the replay hasn't arrived yet
    const pending: [string, number | undefined][] = [];
    const show = (d: string, seq?: number) => {
      if (seq !== undefined && seq <= seen) return;
      term.write(d);
      if (seq !== undefined) seen = seq;
    };
    const offData = window.audial.onTerminalData((d, seq) => { if (seen < 0) pending.push([d, seq]); else show(d, seq); });
    void window.audial.terminalReplay().then((r) => {
      if (r.text) term.write(r.text);
      seen = r.seq;
    }, () => { seen = 0; }).finally(() => {
      for (const [d, seq] of pending.splice(0)) show(d, seq);
    });
    const doPaste = (t: string) => { term.paste(t); term.focus(); };
    const offPaste = window.audial.onPaste(doPaste);
    const onLocal = (e: Event) => doPaste((e as CustomEvent<string>).detail);
    window.addEventListener("audial-paste", onLocal);
    const input = term.onData((d) => window.audial.terminalInput(d));
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    term.focus();
    return () => { ro.disconnect(); input.dispose(); offData(); offPaste(); window.removeEventListener("audial-paste", onLocal); term.dispose(); };
  }, []);
  return <div className="terminal" ref={ref} data-testid="terminal" />;
}
