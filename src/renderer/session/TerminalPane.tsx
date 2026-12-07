// The agent's own interface, in xterm.js. Keystrokes go straight to the agent; quick actions paste text into it.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef } from "react";

/**
 * The terminal is dark in both themes: the agents draw colours meant for a dark ground. The ground matches `.terminal` in
 * styles.css. The ANSI colours are xterm's own, except the three that fall under 3:1 on that ground (black 1.5:1,
 * bright black 2.5:1, magenta 2.8:1), which are lightened to 3.9:1, 5.4:1 and 4.5:1.
 */
export const TERMINAL_THEME = {
  background: "#141414", foreground: "#F2F2F2", cursor: "#F2F2F2", selectionBackground: "#3D3D3D",
  black: "#6E7476", brightBlack: "#8A8C86", magenta: "#9A6EA3",
} as const;

export function TerminalPane() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const term = new Terminal({
      fontFamily: "Menlo, 'SF Mono', Monaco, monospace", fontSize: 12.5, cursorBlink: true, scrollback: 5000,
      allowProposedApi: true, macOptionIsMeta: true,
      theme: TERMINAL_THEME,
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
