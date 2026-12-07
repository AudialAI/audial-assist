// The chat: a centred column of messages that follows the reply while the producer is at the bottom, and the message
// box under it. An empty chat offers a few things to start with. ⌘. (Ctrl+. on Windows) stops a reply from anywhere in the window.
// Messages sent while a reply runs wait at the end of the chat, marked Queued, until the assistant reads them.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { Attached } from "../../shared/attach";
import { restoreDraft, type ChatDecision, type ChatItem, type QueuedMessage, type Restored } from "../../shared/chat";
import { AGENT_NAMES, type AudialStatus } from "../../shared/types";
import { QUICK, type Quick } from "../session/Actions";
import type { Queued } from "../session/SessionView";
import { ChoiceButton } from "../session/ChoiceButton";
import { Composer } from "./Composer";
import { Logo } from "./Logo";
import { FILE_ICON, fileName, Message } from "./Message";
import { ScrollSettle } from "./Steps";
import { useChat } from "./useChat";
import { modKey } from "../keys";
import { Icon } from "../icons/Icon";

const STICK_PX = 80;

/** A message that hasn't reached the assistant yet: dimmed, with what happens next and Cancel (when it can be taken back). */
function QueuedBubble({ text, files, note, onCancel }: { text: string; files: Attached[]; note: string; onCancel?: () => void }) {
  return (
    <div className="msg user queued" data-testid="queued">
      <div className="bubble">
        {files.length > 0 && (
          <div className="msg-files">
            {files.map((f) => (
              <span className="file-chip" key={f.path} title={f.path}><Icon name={FILE_ICON[f.kind]} size={14} /> <span className="file-name">{fileName(f.path)}</span></span>
            ))}
          </div>
        )}
        {text && <div className="msg-text">{text}</div>}
      </div>
      <div className="queued-note">
        <span>{note}</span>
        {onCancel && <button className="link" onClick={onCancel}>Cancel</button>}
      </div>
    </div>
  );
}
const DRUM_LOOP: Quick = { label: "Drum loop", audial: false, prompt: "Make a 4-bar drum loop at 124 BPM" };

export function ChatView({ liveConnected, audial, signIn, draft, setDraft, files, setFiles, onFiles, queued, setQueued, setId }: {
  /** Without Live there is no set, so no assistant yet: the message box says it's waiting for Live. */
  liveConnected: boolean;
  audial: AudialStatus;
  signIn: () => void;
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  files: Attached[];
  setFiles: Dispatch<SetStateAction<Attached[]>>;
  onFiles: (f: Attached[]) => void;
  /** A message sent while the assistant starts, and where it's kept (the session view, so a fallback keeps it). */
  queued: Queued | null;
  setQueued: Dispatch<SetStateAction<Queued | null>>;
  /** The Live set open now (a waiting message remembers the set it was written for). */
  setId: string | null;
}) {
  // A message held while the assistant starts, taken back (Cancel, or refused), goes back to the box, before what's typed there now.
  const giveBack = useCallback((q: { text: string; files: Attached[] }) => {
    setDraft((d) => [q.text, d].filter(Boolean).join("\n"));
    setFiles((cur) => [...q.files, ...cur.filter((c) => !q.files.some((x) => x.path === c.path))]);
  }, [setDraft, setFiles]);
  // Queued messages taken back unread: one block at the top of the box, in the order sent, even when they come back
  // separately. The draft is read from a ref, so two that come back before the next render both count.
  const draftNow = useRef(draft);
  draftNow.current = draft;
  const restored = useRef<Restored | null>(null);
  const { state, agent, resets, send, interrupt, unqueue, answer } = useChat(useCallback((msgs: QueuedMessage[]) => {
    const r = restoreDraft(draftNow.current, restored.current, msgs);
    restored.current = r.restored;
    draftNow.current = r.draft;
    setDraft(r.draft);
    const files = msgs.flatMap((q) => q.files).filter((f, i, all) => all.findIndex((g) => g.path === f.path) === i);
    setFiles((cur) => [...files, ...cur.filter((c) => !files.some((x) => x.path === c.path))]);
  }, [setDraft, setFiles]));
  const name = agent ? AGENT_NAMES[agent] : "the assistant";
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  const toBottom = useCallback(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  // Whether the reader is at the bottom (so the chat follows the reply): on scrolling, and when a stack of steps
  // opens or folds under the pointer.
  const settle = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
    stick.current = near;
    setAtBottom(near);
  }, []);
  // New content (a streamed word, a tool line, a reloaded transcript): follow it while at the bottom.
  useLayoutEffect(() => { if (stick.current) toBottom(); }, [state.items, state.working, toBottom]);
  // …and when sizes change without new content (a growing message box, a narrower window, an opened tool line).
  const empty = state.items.length === 0;
  useEffect(() => {
    const ro = new ResizeObserver(() => { if (stick.current) toBottom(); });
    for (const el of [scroller.current, column.current]) if (el) ro.observe(el);
    return () => ro.disconnect();
  }, [toBottom, empty]);

  // ⌘. (Ctrl+.) stops a reply wherever the focus is.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (modKey(e) && e.key === ".") { e.preventDefault(); interrupt(); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [interrupt]);

  // Text put in the box from outside (a quick action, a suggestion, a file action): focus it, cursor at the end.
  useEffect(() => {
    const el = inputRef.current;
    if (!el || !draft || document.activeElement === el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [draft]);

  // An answered question hands the keyboard back to the message box.
  const answerNow = useCallback((id: string, d: ChatDecision) => {
    answer(id, d);
    inputRef.current?.focus();
  }, [answer]);

  const sendNow = useCallback((text: string, f: Attached[]) => {
    stick.current = true; // the producer's own message always comes into view
    setAtBottom(true);
    return send(text, f);
  }, [send]);

  // A message sent while the assistant starts waits, shown at the end of the chat, and goes once it's ready. Another
  // one sent meanwhile joins it. Cancel (or a refusal) puts it back in the message box.
  const queue = useCallback((text: string, f: Attached[]) => {
    stick.current = true;
    setAtBottom(true);
    setQueued((q) => (q
      ? { ...q, text: [q.text, text].filter(Boolean).join("\n\n"), files: [...q.files, ...f.filter((x) => !q.files.some((y) => y.path === x.path))] }
      : { text, files: f, setId }));
  }, [setQueued, setId]);

  useEffect(() => {
    if (!queued || !state.ready || state.working) return;
    const q = queued;
    setQueued(null);
    void sendNow(q.text, q.files).then((ok) => { if (!ok) giveBack(q); });
  }, [queued, state.ready, state.working, sendNow, giveBack, setQueued]);
  const cancelQueued = () => {
    if (!queued) return;
    giveBack(queued);
    setQueued(null);
    inputRef.current?.focus();
  };

  const items = state.items;
  const last = items[items.length - 1];
  // The reply has begun but nothing of it has arrived yet: its header and the typing dots stand in for it, under
  // the id the reply will have, so nothing moves when it comes.
  const waiting: ChatItem | null = state.working && last?.role === "user"
    ? { id: `a-${last.id}`, role: "assistant", at: last.at, text: "", files: [], parts: [] } : null;
  const lastPart = last?.role === "assistant" ? last.parts[last.parts.length - 1] : undefined;
  const asking = lastPart?.kind === "permission" && lastPart.status === "pending";
  const suggestions = [...QUICK.filter((q) => audial.signedIn || !q.audial).slice(0, 3), DRUM_LOOP];

  return (
    <div className="chatview">
      <div className="transcript" ref={scroller} onScroll={settle} data-testid="transcript">
        {items.length === 0 && !waiting && !queued && state.queued.length === 0 ? (
          <div className="chat-empty">
            <Logo size={44} />
            <h2>What are we making?</h2>
            <div className="suggestions">
              {suggestions.map((s) => s.choices ? (
                <ChoiceButton key={s.label} label={s.label} choices={s.choices} className="suggestion" onPick={setDraft}>
                  <b>{s.label}</b>
                  <span>{s.prompt}</span>
                </ChoiceButton>
              ) : (
                <button key={s.label} className="suggestion" onClick={() => setDraft(s.prompt)}>
                  <b>{s.label}</b>
                  <span>{s.prompt}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="column" ref={column}>
            <ScrollSettle.Provider value={settle}>
            {items.map((item, i) => (
              <Message key={item.id} item={item} agentName={name} onAnswer={answerNow}
                replying={state.working && i === items.length - 1 && item.role === "assistant" && !asking} />
            ))}
            {waiting && <Message key={waiting.id} item={waiting} agentName={name} onAnswer={answerNow} replying />}
            </ScrollSettle.Provider>
            {state.queued.map((q) => (
              <QueuedBubble key={q.id} text={q.text} files={q.files} onCancel={q.cancellable ? () => { unqueue(q.id); inputRef.current?.focus(); } : undefined}
                note={q.step ? `Queued · ${name} reads it after its current step` : `Queued · sends when ${name} finishes`} />
            ))}
            {queued && <QueuedBubble text={queued.text} files={queued.files} note={`Sends when ${name} is ready`} onCancel={cancelQueued} />}
          </div>
        )}
        {!atBottom && items.length > 0 && (
          <div className="to-bottom">
            <button className="btn-square" aria-label="Scroll to the latest message" title="Scroll to the latest message"
              onClick={() => { stick.current = true; setAtBottom(true); scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" }); }}>
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden focusable="false">
                <path d="M12 5v14M5.5 12.5 12 19l6.5-6.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
        )}
      </div>
      <Composer agentName={name} liveConnected={liveConnected} state={state} session={resets} draft={draft} setDraft={setDraft} files={files} setFiles={setFiles} onFiles={onFiles}
        audial={audial} signIn={signIn} send={sendNow} queue={queue} interrupt={interrupt} recall={() => unqueue()} inputRef={inputRef} />
    </div>
  );
}
