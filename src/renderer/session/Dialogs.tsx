import { useEffect, useState } from "react";
import { APP_NAME, CONTACT } from "../../shared/brand";
import type { AgentId, AgentInfo, AudialStatus, Appearance, ChatStyle, Freedom, ProblemReport, Settings } from "../../shared/types";
import { AGENT_NAMES, hasTerminalView } from "../../shared/types";
import { OPENCODE_V1, OPENCODE_V2_TEXT } from "../../shared/opencode";
import { Icon } from "../icons/Icon";
import { TerminalPane } from "./TerminalPane";
import { YouBringTheAi } from "../onboarding/byoAi";
import { UsageSettings } from "../usage/Usage";
import { SIGN_IN_STEPS } from "../onboarding/Onboarding";
import { audialLine } from "./audial";
import { AudialCode } from "./AudialCode";
import { UpdateSettings } from "./Updates";

/** New chat asks first: the conversation can't be reopened afterwards (what changed in Live stays). */
export function NewChat({ agent, onClose }: { agent: AgentId | null; onClose: () => void }) {
  const name = agent ? AGENT_NAMES[agent] : "The assistant";
  return (
    <div className="dialog" role="dialog" aria-label="New chat">
      <h3>Start a new chat?</h3>
      <p className="small">
        This chat closes. The assistant stops, and a new chat starts empty: {name} won't remember this conversation.
        What it changed in Live stays.
      </p>
      <div className="row">
        <button className="btn-quiet" onClick={onClose}>Cancel</button>
        <button className="btn-run" autoFocus onClick={() => { onClose(); void window.audial.newChat(); }}>Start a new chat</button>
      </div>
    </div>
  );
}

export function SwitchAgent({ current, onClose }: { current: AgentId | null; onClose: () => void }) {
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  useEffect(() => { void window.audial.detectAgents().then(setAgents); }, []);
  return (
    <div className="dialog" role="dialog" aria-label="Switch AI">
      <h3>Switch AI</h3>
      <p className="muted small">The other assistant starts in this set's folder and picks up from PROJECT.md.</p>
      {(["claude", "codex", "opencode"] as AgentId[]).map((id) => {
        const a = agents?.find((x) => x.id === id);
        return (
          <button key={id} className="btn-quiet" disabled={!a?.path || id === current}
            onClick={async () => { await window.audial.switchAgent(id); onClose(); }}>
            {AGENT_NAMES[id]}{id === current ? " (running)" : a ? (a.path ? "" : " (not installed)") : "…"}
          </button>
        );
      })}
      <button className="link" onClick={onClose}>Close</button>
    </div>
  );
}

export function Help({ agent, onClose }: { agent: AgentId | null; onClose: () => void }) {
  return (
    <div className="dialog" role="dialog" aria-label="Help">
      <h3>Help</h3>
      {agent && (
        <>
          <h4>Signing in to {AGENT_NAMES[agent]}</h4>
          <ol className="checklist small">{SIGN_IN_STEPS[agent].map((s, i) => <li key={i}>{s.replace(/\*\*/g, "")}</li>)}</ol>
        </>
      )}
      <YouBringTheAi />
      <h4>Connecting Live</h4>
      <ol className="checklist small">
        <li>In Live: Settings → Link, Tempo &amp; MIDI → Control Surface → choose Audial.</li>
        <li>If it isn't in the list, quit and reopen Live.</li>
      </ol>
      <h4>Hit your plan's limit?</h4>
      <p className="small">Click <b>Switch AI</b> to carry on with another assistant in the same set.</p>
      <ReportProblem />
      <button className="link" onClick={onClose}>Close</button>
    </div>
  );
}

const SAVED_IN: Record<NonNullable<ProblemReport>["where"], string> = {
  downloads: "in your Downloads folder", desktop: "on your Desktop", temp: "in a temporary folder",
};

/** Help's Report a problem: the main process saves a report, shows it and opens an email draft to Audial. The app sends
 * nothing itself; the producer attaches the file and sends it, or doesn't. */
function ReportProblem() {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ report: ProblemReport } | null>(null);
  const report = async () => {
    setBusy(true);
    try { setDone({ report: await window.audial.reportProblem() }); }
    catch { setDone({ report: null }); }
    finally { setBusy(false); }
  };
  const r = done?.report;
  return (
    <>
      <h4>Something not working?</h4>
      <p className="small">
        <b>Report a problem</b> saves a file with the app's versions, its last error and the end of its log, and opens
        an email to Audial for you to send. It never holds what you typed, or set, track or file names, and the app
        sends nothing itself.
      </p>
      <button className="btn-quiet" disabled={busy} onClick={() => void report()}>Report a problem</button>
      {done && (
        <div role="status" className="small">
          {r ? <>
            <p>Saved <b>{r.name}</b> {SAVED_IN[r.where]}. Attach it to the email.</p>
            <p className="muted">No email opened? Write to {CONTACT}.</p>
          </> : <p className="bad">Couldn't save the report. Write to {CONTACT} and say what went wrong.</p>}
        </div>
      )}
    </>
  );
}

const APPEARANCE_CHOICES: [Appearance, string][] = [["system", "System"], ["light", "Light"], ["dark", "Dark"]];
const STYLES: [ChatStyle, string][] = [["chat", "Chat (recommended)"], ["terminal", "Terminal"]];

export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const [s, setS] = useState<Settings | null>(null);
  const [audial, setAudial] = useState<AudialStatus | null>(null);
  const [start, setStart] = useState<{ freedom: Freedom; chatStyle: ChatStyle } | null>(null);
  useEffect(() => {
    void window.audial.getSettings().then((x) => { setS(x); setStart({ freedom: x.freedom, chatStyle: x.chatStyle }); });
    void window.audial.audialStatus().then(setAudial);
  }, []);
  if (!s) return null;
  const labels = window.audial.freedomLabels;
  const save = async (patch: Partial<Settings>) => { setS({ ...s, ...patch }); setS(await window.audial.saveSettings(patch)); };
  return (
    <div className="dialog" role="dialog" aria-label="Settings">
      <h3>Settings</h3>
      <h4>How should the assistant change your set?</h4>
      {(Object.keys(labels) as Freedom[]).map((f) => (
        <label key={f} className="radio">
          <input type="radio" name="freedom-setting" checked={s.freedom === f} onChange={() => void save({ freedom: f })} /> {labels[f]}
        </label>
      ))}
      <h4>Show the assistant as</h4>
      {hasTerminalView(s.agent) ? STYLES.map(([style, label]) => (
        <label key={style} className="radio">
          <input type="radio" name="style-setting" checked={s.chatStyle === style} onChange={() => void save({ chatStyle: style })} /> {label}
        </label>
      )) : <p className="small">Codex runs in the chat view so every change can be undone.</p>}
      {(s.freedom !== start?.freedom || s.chatStyle !== start?.chatStyle) && (
        <button className="btn-run" onClick={async () => { await window.audial.restartAgent(); onClose(); }}>Restart the assistant to apply</button>
      )}
      <label className="check">
        <input type="checkbox" checked={s.openWithLive} onChange={(e) => { const on = e.target.checked; setS({ ...s, openWithLive: on }); void window.audial.setOpenWithLive(on); }} />
        Open {APP_NAME} when Live starts
      </label>
      <h4>Appearance</h4>
      <div className="radios" role="radiogroup" aria-label="Appearance">
        {APPEARANCE_CHOICES.map(([a, label]) => (
          <label key={a} className="radio">
            <input type="radio" name="appearance-setting" checked={s.appearance === a} onChange={() => void save({ appearance: a })} /> {label}
          </label>
        ))}
      </div>
      <h4>Audial</h4>
      {audial && <p className="small">{audialLine(audial)}</p>}
      {audial?.signedIn
        ? <button className="btn-quiet" onClick={async () => setAudial(await window.audial.audialSignOut())}>Sign this computer out of Audial</button>
        : <button className="btn-quiet" onClick={async () => setAudial(await window.audial.audialSignIn())}>Sign in to Audial</button>}
      <label className="check">
        <input type="checkbox" checked={s.audialTips !== false} onChange={(e) => void save({ audialTips: e.target.checked })} />
        Tell me when one of Audial's tools can do a job better
      </label>
      <AudialCode />
      <UsageSettings />
      <UpdateSettings />
      <button className="link" onClick={onClose}>Close</button>
    </div>
  );
}

/**
 * OpenCode 2 is installed, which Assist can't run yet: install OPENCODE_V1 in its place, in a terminal here, then start
 * it in this set. OpenCode 2's data folder is moved aside first (main/agents/install.ts), and OpenCode asks for a
 * sign-in again.
 */
export function ReplaceOpenCode({ onClose }: { onClose: () => void }) {
  const [state, setState] = useState<"idle" | "running" | "done" | "failed" | "still-v2">("idle");
  const [movedTo, setMovedTo] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [found, setFound] = useState<AgentInfo | null>(null);
  useEffect(() => window.audial.onTerminalExit(async () => {
    const a = (await window.audial.detectAgents()).find((x) => x.id === "opencode") ?? null;
    setFound(a);
    setState(!a?.path ? "failed" : a.unsupported ? "still-v2" : "done");
  }), []);
  const start = async () => {
    const r = await window.audial.installAgent("opencode");
    setMovedTo(r.movedTo ?? null);
    if (r.started) setState("running");
    else setLink(r.link ?? null);
  };
  const [signingIn, setSigningIn] = useState(false);
  const signIn = async () => { setSigningIn(true); await window.audial.signInAgent("opencode").catch(() => setSigningIn(false)); };
  const startIt = async () => {
    if (signingIn) await window.audial.stopTerminal();
    for (const n of await window.audial.notices()) if (n.kind === "opencode-v2") await window.audial.dismissNotice(n.id);
    onClose();
    await window.audial.switchAgent("opencode");
  };
  return (
    <div className="dialog wide" role="dialog" aria-label={`Install OpenCode ${OPENCODE_V1}`}>
      <h3>Install OpenCode {OPENCODE_V1}</h3>
      <p className="small">{OPENCODE_V2_TEXT}</p>
      <p className="muted small">Installing it replaces OpenCode 2. Your OpenCode 2 chats and sign-ins are kept in a folder
        beside OpenCode's own, and you sign in to OpenCode again.</p>
      {state === "idle" && !link && <button className="btn-run" onClick={() => void start()}>Install OpenCode {OPENCODE_V1}</button>}
      {link && <p className="small">Install it from <a href="#" onClick={(e) => { e.preventDefault(); void window.audial.openExternal(link); }}>its download page</a>, then restart Assist.</p>}
      {movedTo && <p className="muted small">OpenCode 2's chats and sign-ins were moved to {movedTo}.</p>}
      {state !== "idle" && <TerminalPane />}
      {state === "failed" && <p className="bad small">The installer didn't finish. Check the terminal above, then try again.</p>}
      {state === "still-v2" && <p className="bad small">OpenCode {found?.version} is still the one found, at {found?.path}. Uninstall
        OpenCode 2 the way you installed it, then try again.</p>}
      {state === "done" && <p className="ok small"><Icon name="check" size={14} /> OpenCode {found?.version} installed.
        {signingIn ? " Sign in in the terminal above, then start it." : " Sign in to it, then start it."}</p>}
      <div className="row">
        <button className="link" onClick={onClose}>Close</button>
        {state === "done" && !signingIn && <button className="btn-quiet" onClick={() => void signIn()}>Sign in</button>}
        {state === "done" && <button className="btn-run" onClick={() => void startIt()}>Start OpenCode</button>}
      </div>
    </div>
  );
}
