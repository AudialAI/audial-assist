// The message box: files as chips (with what can be done with them), a text box that grows, attach, and Send; Stop
// shows while the assistant replies. Enter sends, Shift+Enter starts a new line, Esc stops a reply. As in the CLIs, a
// message sent while the assistant replies waits (Queued, in the chat) until it reads it, and ↑ in the empty box brings
// what waits back to edit. It takes typing while the assistant starts: a message sent then waits (in the chat) and goes
// once the assistant is ready. A chip can be clicked to highlight it; Backspace or Delete then removes it.
import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction } from "react";
import { actionsFor, type Attached } from "../../shared/attach";
import { ChoiceButton } from "../session/ChoiceButton";
import type { ChatModel, ChatState } from "../../shared/chat";
import type { AudialStatus, Speed } from "../../shared/types";
import { FILE_ICON, fileName } from "./Message";
import { Icon } from "../icons/Icon";

const MAX_HEIGHT = 220;

const SPEED_OPTIONS: { id: Speed; label: string; hint: (agent: string) => string }[] = [
  { id: "fast", label: "Fast", hint: () => "Quicker replies, less thinking" },
  { id: "thorough", label: "Thorough", hint: (agent) => `Uses your ${agent} setting` },
];

/**
 * The model and speed in the footer: a menu of the models the running assistant offers, and Fast or Thorough (saved
 * for every chat). Choosing one tells the assistant.
 */
function ModelMenu({ model, agentName, disabled }: { model: string | null; agentName: string; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<ChatModel[]>([]);
  const [picked, setPicked] = useState<ChatModel | null>(null); // what the producer chose in this session
  const [speed, setSpeed] = useState<Speed | null>(null);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let live = true;
    void window.audial.getSettings().then((s) => { if (live) setSpeed(s.speed); }).catch(() => {});
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  const toggle = () => {
    if (open) { setOpen(false); return; }
    setOpen(true);
    void window.audial.chatModels().then(setModels).catch(() => setModels([]));
  };
  const choose = (m: ChatModel) => {
    setOpen(false);
    setPicked(m);
    button.current?.focus();
    void window.audial.chatSetModel(m.id).catch(() => setPicked(null));
  };
  const chooseSpeed = (next: Speed) => {
    setOpen(false);
    button.current?.focus();
    if (next === speed) return;
    const was = speed;
    setSpeed(next);
    void window.audial.chatSetSpeed(next).then((s) => setSpeed(s.speed)).catch(() => setSpeed(was));
  };
  const name = picked?.label ?? models.find((m) => m.id === model)?.label ?? model;
  const current = picked?.id ?? models.find((m) => m.id === model)?.id;
  const speedLabel = SPEED_OPTIONS.find((o) => o.id === speed)?.label ?? null;
  const label = [name, speedLabel].filter(Boolean).join(" · ");

  return (
    <span className="model-menu" ref={root} onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); button.current?.focus(); } }}>
      <button ref={button} className="model" aria-haspopup="listbox" aria-expanded={open} aria-label={`Model: ${label}`}
        title="The model the assistant uses, and how long it thinks" disabled={disabled} onClick={toggle}>
        {name && <span className="model-name">{name}</span>}
        {speedLabel && <span className="model-speed">{name ? "· " : ""}{speedLabel}</span>}
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="model-pop">
          <div className="model-head muted small">Model</div>
          <div role="listbox" aria-label="Models" className="model-list">
            {models.length === 0 && <div className="muted small model-empty">No other models to choose from.</div>}
            {models.map((m) => (
              <button key={m.id} role="option" aria-selected={m.id === current} className={`model-opt${m.id === current ? " current" : ""}`}
                onClick={() => choose(m)}>{m.label}</button>
            ))}
          </div>
          <div className="model-head muted small">Speed</div>
          <div role="listbox" aria-label="Speed" className="model-list">
            {SPEED_OPTIONS.map((o) => (
              <button key={o.id} role="option" aria-selected={o.id === speed} className={`model-opt speed-opt${o.id === speed ? " current" : ""}`}
                onClick={() => chooseSpeed(o.id)}>
                <span>{o.label}</span>
                <span className="speed-hint">{o.hint(agentName)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </span>
  );
}

export function Composer({ agentName, liveConnected, state, session, draft, setDraft, files, setFiles, onFiles, audial, signIn, send, queue, interrupt, recall, inputRef }: {
  agentName: string;
  liveConnected: boolean;
  state: ChatState;
  /** Changes with each new assistant session, so the model menu forgets a model picked in the last one. */
  session: number;
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  files: Attached[];
  setFiles: Dispatch<SetStateAction<Attached[]>>;
  onFiles: (f: Attached[]) => void;
  audial: AudialStatus;
  signIn: () => void;
  send: (text: string, files: Attached[]) => Promise<boolean>;
  /** A message sent before the assistant is ready: the chat keeps it and sends it once it is. */
  queue: (text: string, files: Attached[]) => void;
  interrupt: () => void;
  /** ↑ in the empty box: the messages waiting for the assistant come back to it. */
  recall: () => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const sending = useRef(false);
  const canSend = !state.exited && (draft.trim() !== "" || files.length > 0);
  const waiting = state.queued.length > 0;
  const recallable = state.queued.some((q) => q.cancellable);
  // The highlighted chip (the focused one), and where the keyboard goes after one is removed.
  const [selected, setSelected] = useState<string | null>(null);
  const chipBox = useRef<HTMLDivElement>(null);
  const focusAfter = useRef<number | null>(null); // a chip's index, or -1 for the message box
  useEffect(() => {
    const i = focusAfter.current;
    if (i === null) return;
    focusAfter.current = null;
    const chip = i >= 0 ? chipBox.current?.querySelectorAll<HTMLElement>("[data-testid=file-chip]")[i] : undefined;
    (chip ?? inputRef.current)?.focus();
  }, [files, inputRef]);
  /** Remove a chip. From the keyboard the next one is highlighted (or the one before, or the box); from its × the
   * keyboard goes back to the box. */
  const removeChip = (file: string, next: "chip" | "box") => {
    const i = files.findIndex((f) => f.path === file);
    if (i < 0) return;
    focusAfter.current = next === "chip" && files.length > 1 ? Math.min(i, files.length - 2) : -1;
    setFiles((cur) => cur.filter((f) => f.path !== file));
  };

  // The box grows with the text, up to a limit; then it scrolls.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
    el.style.overflowY = el.scrollHeight > MAX_HEIGHT ? "auto" : "hidden";
  }, [draft, inputRef]);

  // The cursor waits in the box from the start, and again once the assistant is ready (unless the producer is busy
  // elsewhere in the window).
  useEffect(() => {
    if (!state.exited && (document.activeElement === document.body || document.activeElement === null)) inputRef.current?.focus();
  }, [state.ready, state.exited, inputRef]);

  const submit = async () => {
    if (!canSend || sending.current) return;
    const text = draft.trim();
    const sent = files;
    if (!state.ready) { // still starting: the chat holds it until the assistant is ready
      queue(text, sent);
      setDraft("");
      setFiles([]);
      inputRef.current?.focus();
      return;
    }
    sending.current = true;
    setDraft("");
    setFiles([]);
    const ok = await send(text, sent).catch(() => false);
    sending.current = false;
    if (!ok) { // not taken (the assistant isn't there): give the message back
      setDraft((d) => d || text);
      setFiles((f) => (f.length ? f : sent));
    }
    inputRef.current?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    } else if (e.key === "Escape" && (state.working || waiting)) {
      e.preventDefault();
      interrupt();
    } else if (e.key === "ArrowUp" && recallable && draft === "" && files.length === 0 && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      recall();
    }
  };

  const pick = () => { void window.audial.pickFiles().then((f) => { if (f.length) onFiles(f); }); };
  const actions = actionsFor(files).filter((a) => a.id !== "add");
  const locked = actions.some((a) => a.audial) && !audial.signedIn;

  return (
    <div className="composer" data-testid="composer">
      <div className={`composer-box${state.ready ? "" : " starting"}`} onClick={(e) => { if (e.target === e.currentTarget) inputRef.current?.focus(); }}>
        {files.length > 0 && (
          <div className="composer-files">
            <div className="composer-chips" ref={chipBox}>
              {files.map((f) => (
                <span className={`file-chip${selected === f.path ? " selected" : ""}`} key={f.path} title={f.path} data-testid="file-chip"
                  tabIndex={0} role="group" aria-label={`${fileName(f.path)}: Backspace removes it`} aria-keyshortcuts="Backspace Delete"
                  onFocus={() => setSelected(f.path)} onBlur={() => setSelected((cur) => (cur === f.path ? null : cur))}
                  onKeyDown={(e) => {
                    if (e.key === "Backspace" || e.key === "Delete") { e.preventDefault(); if (!e.repeat) removeChip(f.path, "chip"); }
                    else if (e.key === "Escape") { e.preventDefault(); inputRef.current?.focus(); }
                  }}>
                  <Icon name={FILE_ICON[f.kind]} size={14} /> <span className="file-name">{fileName(f.path)}</span>
                  <button className="chip-x" aria-label={`Remove ${fileName(f.path)}`} title="Remove" tabIndex={-1}
                    onClick={() => removeChip(f.path, "box")}>×</button>
                </span>
              ))}
            </div>
            {actions.length > 0 && (
              <div className="composer-actions">
                {actions.map((a) => {
                  const lock = a.audial && !audial.signedIn;
                  if (a.choices && !lock) {
                    return <ChoiceButton key={a.id} label={a.label} choices={a.choices} className="btn-quiet action" title={a.prompt}
                      onPick={(p) => { setDraft(p); setFiles([]); }} />;
                  }
                  return (
                    <button key={a.id} className="btn-quiet action" title={lock ? "Needs an Audial sign-in" : a.prompt}
                      onClick={() => { if (lock) signIn(); else { setDraft(a.prompt); setFiles([]); } }}>
                      {lock && <Icon name="lock" size={13} />}{a.label}
                    </button>
                  );
                })}
              </div>
            )}
            {locked && <div className="muted small">Audial's tools need an Audial sign-in. Sending files with your message and importing are free.</div>}
          </div>
        )}
        <textarea ref={inputRef} rows={1} value={draft} disabled={!!state.exited} aria-label={`Message ${agentName}`}
          placeholder={state.exited ? "The assistant stopped. Use Restart in the panel." : state.ready ? `Message ${agentName}…`
            : liveConnected ? `Starting ${agentName}…` : "Waiting for Ableton Live…"}
          onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} />
        <div className="composer-row">
          <button className="btn-square icon-btn" aria-label="Add files" title="Add files" onClick={pick}>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden focusable="false">
              <path d="M20.5 11.5 12 20a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8"
                fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <span className="spacer" />
          {state.working && (
            <button className="btn-square send stop" aria-label="Stop" title="Stop (Esc)" onClick={interrupt}>
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden focusable="false"><rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor" /></svg>
            </button>
          )}
          {(!state.working || canSend) && (
            <button className="btn-square send" aria-label="Send" disabled={!canSend} onClick={() => void submit()}
              title={state.working ? "Queue (Enter)" : "Send (Enter)"}>
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden focusable="false">
                <path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          )}
        </div>
      </div>
      <div className="composer-foot">
        {(state.model || state.ready) && <ModelMenu key={session} model={state.model} agentName={agentName} disabled={state.working || state.exited} />}
        <span>{state.working ? "Enter to queue · Esc to stop" : recallable ? "↑ to edit what's queued · Enter to send" : "Enter to send · Shift+Enter for a new line"}</span>
      </div>
    </div>
  );
}
