// The chat as the main process keeps it: a snapshot, then the numbered events after it. A window that (re)loads
// mid-reply gets the reply once: events the snapshot already holds are skipped. A new assistant session restarts the
// numbering and says so (onChatReset), and the snapshot is fetched again.
import { useCallback, useEffect, useState } from "react";
import type { Attached } from "../../shared/attach";
import { applyChatEvent, emptyChat, type ChatDecision, type ChatEvent, type ChatState } from "../../shared/chat";
import type { AgentId } from "../../shared/types";

export interface Chat {
  state: ChatState;
  /** The assistant this chat is with (from the running session), or null while none is running. */
  agent: AgentId | null;
  /** Counts chat resets (a new assistant session: Switch AI, Restart, another set): per-session UI starts over. */
  resets: number;
  send(text: string, files: Attached[]): Promise<boolean>;
  interrupt(): void;
  answer(id: string, d: ChatDecision): void;
}

export function useChat(): Chat {
  const [state, setState] = useState<ChatState>(emptyChat);
  const [agent, setAgent] = useState<AgentId | null>(null);
  const [resets, setResets] = useState(0);
  useEffect(() => {
    let seen = -1; // -1: waiting for a snapshot; events meanwhile are held and sorted out when it comes
    let held: [number, ChatEvent][] = [];
    let load = 0;
    const fetchSnapshot = () => {
      const mine = ++load;
      seen = -1;
      held = [];
      void window.audial.chatSnapshot().catch(() => ({ state: emptyChat(), seq: 0, agent: null })).then((snap) => {
        if (mine !== load) return; // a newer reset asked again
        let s = snap.state;
        seen = snap.seq;
        for (const [seq, e] of held.splice(0)) {
          if (seq <= seen) continue;
          s = applyChatEvent(s, e);
          seen = seq;
        }
        setState(s);
        setAgent(snap.agent);
      });
    };
    const offEvent = window.audial.onChatEvent((seq, e) => {
      if (seen < 0) { held.push([seq, e]); return; }
      if (seq <= seen) return;
      seen = seq;
      setState((s) => applyChatEvent(s, e));
    });
    const offReset = window.audial.onChatReset(() => { setResets((n) => n + 1); fetchSnapshot(); });
    fetchSnapshot();
    return () => { load++; offEvent(); offReset(); };
  }, []);
  const send = useCallback((text: string, files: Attached[]) => window.audial.chatSend(text, files), []);
  const interrupt = useCallback(() => { void window.audial.chatInterrupt(); }, []);
  const answer = useCallback((id: string, d: ChatDecision) => { void window.audial.chatAnswer(id, d); }, []);
  return { state, agent, resets, send, interrupt, answer };
}
