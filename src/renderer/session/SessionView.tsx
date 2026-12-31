import { useCallback, useEffect, useState } from "react";
import type { Attached } from "../../shared/attach";
import { siteLink } from "../../shared/brand";
import { viewFor, type AudialStatus, type ChatStyle, type LiveState, type Notice, type Settings, type Turn, type UndoEntry } from "../../shared/types";
import { ChatView } from "../chat/ChatView";
import { Cards } from "./Cards";
import { AddFiles, QuickActions } from "./Actions";
import { Attachments, DropOverlay, useFileDrop } from "./Attachments";
import { audialLine } from "./audial";
import { AudialCode } from "./AudialCode";
import { OPENCODE_V2 } from "../../shared/opencode";
import { Help, NewChat, UpdateOpenCode, SettingsDialog, SwitchAgent } from "./Dialogs";
import { ExportPanel } from "./Exports";
import { History } from "./History";
import { LiveStrip } from "./LiveStrip";

// Whether the side panel is open is this Mac's preference, kept in the window's storage (it may be unavailable).
const PANEL_KEY = "audial.sidePanel";
function panelWasOpen(): boolean {
  try { return localStorage.getItem(PANEL_KEY) !== "closed"; } catch { return true; }
}
function rememberPanel(open: boolean): void {
  try { localStorage.setItem(PANEL_KEY, open ? "open" : "closed"); } catch { /* it opens next time */ }
}
import { TerminalPane } from "./TerminalPane";

/** A message waiting for the assistant to be ready, and the Live set it was written for. */
export interface Queued { text: string; files: Attached[]; setId: string | null }

export function SessionView({ settings }: { settings: Settings }) {
  const [live, setLive] = useState<LiveState>({ connected: false });
  const [turns, setTurns] = useState<Turn[]>([]);
  const [history, setHistory] = useState<UndoEntry[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [audial, setAudial] = useState<AudialStatus>({ signedIn: false });
  const [dialog, setDialog] = useState<"new-chat" | "switch" | "help" | "settings" | "opencode" | null>(null);
  const [agent, setAgent] = useState(settings.agent);
  const [files, setFiles] = useState<Attached[]>([]);
  const addFiles = useCallback((more: Attached[]) => {
    setFiles((cur) => [...cur, ...more.filter((m) => !cur.some((c) => c.path === m.path))]);
  }, []);
  // Chat or terminal: the running assistant's style (it falls back to the terminal when the chat can't start).
  const [style, setStyle] = useState<ChatStyle>(viewFor(settings.agent, settings.chatStyle));
  const [draft, setDraft] = useState("");
  // A message sent while the assistant starts (ChatView sends it once it's ready). Kept here, not in ChatView, so it
  // isn't lost when the chat can't start and the terminal takes its place.
  const [queued, setQueued] = useState<Queued | null>(null);
  const [panelOpen, setPanelOpen] = useState(panelWasOpen);
  const togglePanel = useCallback(() => setPanelOpen((o) => { rememberPanel(!o); return !o; }), []);
  const chat = style === "chat";
  useEffect(() => {
    void window.audial.chatStyle().then(setStyle);
    return window.audial.onChatStyle(setStyle);
  }, []);
  const dragging = useFileDrop(useCallback((paths: string[]) => { void window.audial.fileKinds(paths).then(addFiles); }, [addFiles]));
  useEffect(() => {
    void window.audial.liveState().then(setLive);
    void window.audial.audialStatus().then(setAudial);
    void window.audial.notices().then(setNotices);
    void window.audial.turns().then((t) => setTurns(t.turns));
    void window.audial.listUndo().then(setHistory);
    const offs = [
      window.audial.onUndoChanged(setHistory),
      window.audial.onLiveState(setLive),
      window.audial.onTurns(setTurns),
      window.audial.onNotices(setNotices),
      window.audial.onAudialStatus(setAudial),
    ];
    return () => offs.forEach((f) => f());
  }, []);
  // Quick actions and file choices: into the message box (on a new line after what's there), or the terminal's prompt.
  const paste = useCallback((t: string) => {
    if (!chat) return pasteToAgent(t);
    const text = t.replace(/[\r\n]+$/, "");
    setDraft((d) => (d.trim() ? `${d.replace(/\s+$/, "")}\n${text}` : text));
  }, [chat]);
  useEffect(() => (chat ? window.audial.onPaste(paste) : undefined), [chat, paste]);
  // The chat couldn't start and the terminal took its place: the waiting message goes to its prompt (not sent), its
  // files back to the attachments. (The terminal listens by now: a child's effects run before its parent's.)
  useEffect(() => {
    if (chat || !queued) return;
    setQueued(null);
    if (queued.files.length) addFiles(queued.files);
    if (queued.text) pasteToAgent(queued.text);
  }, [chat, queued, addFiles]);
  // Live opened another set before the assistant was ready: the message was meant for the first one, so it goes back
  // to the box.
  useEffect(() => {
    if (!queued || !queued.setId || !live.set_id || live.set_id === queued.setId) return;
    setQueued(null);
    setDraft((d) => (d ? `${queued.text}\n${d}` : queued.text));
    setFiles((cur) => [...queued.files, ...cur.filter((c) => !queued.files.some((x) => x.path === c.path))]);
  }, [queued, live.set_id]);
  const signIn = async () => setAudial(await window.audial.audialSignIn());
  const changed = turns.some((t) => t.changed);
  return (
    <div className="session">
      <LiveStrip live={live} nudgeSave={live.connected && !live.file_path && changed}
        panel={{ open: panelOpen, notices: notices.length, toggle: togglePanel }} onNewChat={() => setDialog("new-chat")} onSwitch={() => setDialog("switch")} onHelp={() => setDialog("help")} onSettings={() => setDialog("settings")} />
      <div className="main">
        <div className="chat">
          {chat ? (
            <ChatView liveConnected={live.connected} audial={audial} signIn={() => void signIn()} draft={draft} setDraft={setDraft}
              files={files} setFiles={setFiles} onFiles={addFiles} queued={queued} setQueued={setQueued} setId={live.set_id ?? null} />
          ) : (
            <>
              <Attachments files={files} setFiles={setFiles} audial={audial} paste={paste} signIn={() => void signIn()} />
              <TerminalPane />
            </>
          )}
        </div>
        <div className={panelOpen ? "panel-wrap" : "panel-wrap closed"}>
          <aside className="panel" id="side-panel" aria-label="Side panel">
            {notices.map((n) => <NoticeCard key={n.id} n={n} signIn={signIn} signedIn={audial.signedIn} onOpenCode={() => setDialog("opencode")} />)}
            <section>
              <h4>Quick actions</h4>
              <QuickActions audial={audial} paste={paste} signIn={() => void signIn()} live={live} />
            </section>
            <section>
              {!chat && <AddFiles onFiles={addFiles} />}
              <div className="muted small audial-line">
                {audialLine(audial)}
                {!audial.signedIn && <button className="link" onClick={() => void signIn()}>Sign in to Audial</button>}
              </div>
              <AudialCode />
            </section>
            <section>
              <h4>What changed</h4>
              <Cards turns={turns} live={live} history={history} />
            </section>
            <section>
              <h4>History</h4>
              <History entries={history} turns={turns} live={live.connected ? `connected:${live.set_id ?? ""}` : "disconnected"} />
            </section>
            <section>
              <h4>Exports</h4>
              {/* the newest turn and its end: the count stops changing once the list holds its most */}
              <ExportPanel refreshKey={`${turns.at(-1)?.id ?? ""}:${turns.at(-1)?.endedAt ?? ""}`} />
            </section>
          </aside>
        </div>
      </div>
      {dragging && <DropOverlay />}
      {dialog === "new-chat" && <NewChat agent={agent} onClose={() => setDialog(null)} />}
      {dialog === "switch" && <SwitchAgent current={agent} onClose={() => { setDialog(null); void window.audial.getSettings().then((s) => setAgent(s.agent)); }} />}
      {dialog === "help" && <Help agent={agent} onClose={() => setDialog(null)} />}
      {dialog === "settings" && <SettingsDialog onClose={() => setDialog(null)} />}
      {dialog === "opencode" && <UpdateOpenCode onClose={() => setDialog(null)} />}
    </div>
  );
}

/** Put text in the agent's prompt; the user reads it and presses Enter. */
export function pasteToAgent(t: string): void {
  window.dispatchEvent(new CustomEvent("audial-paste", { detail: t.replace(/[\r\n]+$/, "") }));
}

function NoticeCard({ n, signIn, signedIn, onOpenCode }: { n: Notice; signIn: () => Promise<void>; signedIn: boolean; onOpenCode: () => void }) {
  const [busy, setBusy] = useState(false);
  const reconnect = () => { setBusy(true); void window.audial.reconnectTools().finally(() => setBusy(false)); };
  return (
    <div className={`notice ${n.kind}`}>
      <span>{n.text}</span>
      {n.kind === "tools-failed" && <button className="btn-quiet" disabled={busy} onClick={reconnect}>{busy ? "Reconnecting…" : "Reconnect"}</button>}
      {n.kind === "audial-plan" && <button className="btn-quiet" onClick={() => void window.audial.openExternal(siteLink("/pricing", "plan-notice"))}>See plans</button>}
      {n.kind === "audial-signed-out" && <button className="btn-quiet" onClick={() => void signIn()}>Sign in again</button>}
      {n.kind === "audial-tip" && <>
        <button className="btn-quiet" onClick={() => void window.audial.openExternal(siteLink("/tools", "audial-tip"))}>See tools</button>
        {!signedIn && <button className="btn-quiet" onClick={() => void signIn()}>Sign in</button>}
        <button className="link" onClick={() => { void window.audial.saveSettings({ audialTips: false }); void window.audial.dismissNotice(n.id); }}>
          Don't show these</button>
      </>}
      {n.kind === "opencode-v2" && <button className="btn-quiet" onClick={onOpenCode}>Install OpenCode {OPENCODE_V2}</button>}
      {n.kind === "agent-exited" && <button className="btn-quiet" onClick={() => void window.audial.restartAgent()}>Restart</button>}
      {n.kind !== "starting" && <button className="link" onClick={() => void window.audial.dismissNotice(n.id)}>Dismiss</button>}
    </div>
  );
}
