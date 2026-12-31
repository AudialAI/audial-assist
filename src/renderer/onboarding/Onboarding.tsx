// First run, journey steps 4–13: choose the AI, install and sign in to it, connect Live, Audial, freedom.
import { useEffect, useState } from "react";
import { APP_NAME, siteLink, TAGLINE } from "../../shared/brand";
import type { TelemetryView } from "../../shared/telemetry";
import type { AgentId, AgentInfo, AudialStatus, Freedom, LiveState } from "../../shared/types";
import { AGENT_NAMES } from "../../shared/types";
import { OPENCODE_V1, OPENCODE_V2_TEXT } from "../../shared/opencode";
import { AudialCode } from "../session/AudialCode";
import { TerminalPane } from "../session/TerminalPane";
import { audialLine } from "../session/audial";
import { Logo } from "../chat/Logo";
import { UsageChoiceStep } from "../usage/Usage";
import { AUDIAL_PLAN_LINE, BYO_AI, BYO_LEAD, VendorLinks } from "./byoAi";
import { KEYS } from "../keys";
import { Icon } from "../icons/Icon";

type Step = "welcome" | "usage" | "choose" | "install" | "signin" | "live" | "audial" | "freedom";

const CARDS: { id: AgentId; title: string; sub: string; pitch: string }[] = [
  { id: "claude", title: "Claude", sub: "uses Claude Code", pitch: "Claude Code is Anthropic's free command-line app. It runs on your Claude plan or your Anthropic API credits." },
  { id: "codex", title: "ChatGPT", sub: "uses Codex", pitch: "Codex is OpenAI's free command-line app. It runs on your ChatGPT plan or your OpenAI API credits." },
  { id: "opencode", title: "Other or free models", sub: "uses OpenCode", pitch: "OpenCode is a free command-line app that works with many AI providers, free open-source models and models on your Mac." },
];

export const SIGN_IN_STEPS: Record<AgentId, string[]> = {
  claude: ["Pick a text style and press Enter.", "Choose **Claude account with subscription**.",
    "Your browser opens claude.ai: click **Authorize**.", "When the browser says you can close it, come back here.",
    "When asked whether you trust the folder, choose **Yes, I trust this folder**.",
    "When you see Claude Code's prompt, click **Continue**."],
  codex: ["Your browser opens ChatGPT: sign in there.", "If it doesn't open, open the link Codex shows in the terminal.",
    "When the terminal says you're signed in, click **Continue**."],
  opencode: ["Pick your AI provider from the list (a plan sign-in, an API key, or a local model).",
    "Follow its steps; some open your browser.", "When it says you're signed in, click **Continue**."],
};

function Md({ text }: { text: string }) {
  const parts = text.split(/\*\*(.+?)\*\*/g);
  return <>{parts.map((p, i) => (i % 2 ? <b key={i}>{p}</b> : p))}</>;
}

/** askUsage: the usage-sharing choice hasn't been made yet (it comes after the welcome); onUsage gets the choice. */
export function Onboarding({ onDone, askUsage = false, onUsage }: { onDone: () => void; askUsage?: boolean; onUsage?: (v: TelemetryView) => void }) {
  const [step, setStep] = useState<Step>("welcome");
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agent, setAgent] = useState<AgentId | null>(null);
  const detect = async () => { const a = await window.audial.detectAgents(); setAgents(a); return a; };
  useEffect(() => { void detect(); }, []);
  const info = agents.find((a) => a.id === agent);

  const choose = async (id: AgentId) => {
    setAgent(id);
    await window.audial.saveSettings({ agent: id });
    const a = (await detect()).find((x) => x.id === id);
    setStep(a?.path && !a.unsupported ? "signin" : "install");
  };

  return (
    <div className="onboarding">
      {step === "welcome" && (
        <section className="step">
          <h1 className="brand-title"><Logo size={30} />{APP_NAME}</h1>
          <p className="tagline">{TAGLINE}</p>
          <p>Use your own AI (Claude, ChatGPT or another) to build in your Ableton Live set, with Audial's
            tools for stems, synth presets and more built in.</p>
          <button className="btn-run" onClick={() => setStep(askUsage ? "usage" : "choose")}>Get started</button>
        </section>
      )}
      {step === "usage" && <UsageChoiceStep onChosen={(v) => { onUsage?.(v); setStep("choose"); }} />}
      {step === "choose" && (
        <section className="step">
          <h2>Choose your AI</h2>
          <div className="byo" data-testid="byo-ai">
            <p><b>You bring the AI.</b> {BYO_LEAD}</p>
          </div>
          <div className="agent-cards">
            {CARDS.map((c) => {
              const a = agents.find((x) => x.id === c.id);
              return (
                <div key={c.id} className="agent-option" data-testid="agent-option">
                  <button className="agent-card" onClick={() => void choose(c.id)}>
                    <b>{c.title}</b><span className="muted">{c.sub}</span>
                    <span>{BYO_AI[c.id].billing}</span>
                    <span className={a?.path && !a.unsupported ? "ok" : "muted"}>{a?.path ? `Installed · ${a.version ?? "?"}${a.unsupported ? " (not supported yet)" : ""}` : "Not installed"}</span>
                  </button>
                  <VendorLinks agent={c.id} />
                </div>
              );
            })}
          </div>
          <p className="muted small">{AUDIAL_PLAN_LINE}</p>
        </section>
      )}
      {step === "install" && agent && <Install agent={agent} replacing={!!info?.unsupported} detect={detect} onNext={() => setStep("signin")} onBack={() => setStep("choose")} />}
      {step === "signin" && agent && <SignIn agent={agent} info={info} detect={detect} onNext={() => setStep("live")} />}
      {step === "live" && <ConnectLive onNext={() => setStep("audial")} />}
      {step === "audial" && <AudialStep onNext={() => setStep("freedom")} />}
      {step === "freedom" && <FreedomStep onDone={onDone} />}
    </div>
  );
}

/** replacing: OpenCode 2 is installed, which Assist can't run yet: this installs OPENCODE_V1 in its place. */
function Install({ agent, replacing = false, detect, onNext, onBack }: { agent: AgentId; replacing?: boolean; detect: () => Promise<AgentInfo[]>; onNext: () => void; onBack: () => void }) {
  const [state, setState] = useState<"idle" | "running" | "done" | "failed" | "still-v2">("idle");
  const [link, setLink] = useState<string | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  const [movedTo, setMovedTo] = useState<string | null>(null);
  const [stillAt, setStillAt] = useState<string | null>(null);
  useEffect(() => window.audial.onTerminalExit(async () => {
    const a = (await detect()).find((x) => x.id === agent);
    setVersion(a?.version ?? null);
    if (a?.unsupported) { setStillAt(a.path); setState("still-v2"); return; }
    setState(a?.path ? "done" : "failed");
  }), [agent]);
  const start = async () => {
    const r = await window.audial.installAgent(agent);
    setMovedTo(r.movedTo ?? null);
    if (r.started) setState("running");
    else setLink(r.link ?? null);
  };
  const card = CARDS.find((c) => c.id === agent)!;
  return (
    <section className="step">
      {replacing ? <>
        <h2>OpenCode 2 isn't supported yet</h2>
        <p>{OPENCODE_V2_TEXT}</p>
        <p className="muted small">Installing it replaces OpenCode 2. Your OpenCode 2 chats and sign-ins are kept in a
          folder beside OpenCode's own, and you sign in to OpenCode again.</p>
      </> : <>
        <h2>{AGENT_NAMES[agent]} isn't installed yet</h2>
        <p>{card.pitch}</p>
      </>}
      {state === "idle" && !link && <button className="btn-run" onClick={() => void start()}>{replacing ? `Install OpenCode ${OPENCODE_V1}` : "Install"}</button>}
      {movedTo && <p className="muted small">OpenCode 2's chats and sign-ins were moved to {movedTo}.</p>}
      {state === "still-v2" && <p className="bad">OpenCode {version} is still the one found, at {stillAt}. Uninstall OpenCode 2 the way you
        installed it, then try again.</p>}
      {link && <p>Install it from <a href="#" onClick={(e) => { e.preventDefault(); void window.audial.openExternal(link); }}>its download page</a>, then come back.</p>}
      {state !== "idle" && <TerminalPane />}
      {state === "done" && <p className="ok"><Icon name="check" size={14} /> {AGENT_NAMES[agent]} {version} installed</p>}
      {state === "failed" && <p className="bad">The installer didn't finish. Check the terminal above, then try again.</p>}
      <div className="row">
        <button className="btn-quiet" onClick={onBack}>Back</button>
        <button className="btn-run" disabled={state !== "done"} onClick={onNext}>Continue</button>
      </div>
    </section>
  );
}

function SignIn({ agent, info, detect, onNext }: { agent: AgentId; info?: AgentInfo; detect: () => Promise<AgentInfo[]>; onNext: () => void }) {
  const [running, setRunning] = useState(false);
  const [notYet, setNotYet] = useState(false);
  const already = info?.signedIn === true && !running;
  const start = async () => { setNotYet(false); setRunning(true); await window.audial.signInAgent(agent); };
  const cont = async () => {
    if (running) await window.audial.stopTerminal();
    setRunning(false);
    const a = (await detect()).find((x) => x.id === agent);
    if (a?.signedIn === false && !notYet) { setNotYet(true); return; }
    onNext();
  };
  return (
    <section className="step">
      <h2>Sign in to {AGENT_NAMES[agent]}</h2>
      {already ? <p className="ok"><Icon name="check" size={14} /> Already signed in</p> : (
        <>
          <p>{AGENT_NAMES[agent]} signs you in itself, in the terminal below. This app never sees your login.</p>
          <ol className="checklist">{SIGN_IN_STEPS[agent].map((s, i) => <li key={i}><Md text={s} /></li>)}</ol>
          {!running && <button className="btn-run" onClick={() => void start()}>Sign in</button>}
          {running && <TerminalPane />}
        </>
      )}
      {notYet && <p className="warn">Not signed in yet. Finish the steps above, or click Continue to go on anyway.</p>}
      <div className="row"><button className={already || running ? "btn-run" : "btn-quiet"} onClick={() => void cont()}>Continue</button></div>
    </section>
  );
}

function ConnectLive({ onNext }: { onNext: () => void }) {
  const [apps, setApps] = useState<{ name: string; version: string }[] | null>(null);
  const [install, setInstall] = useState<{ ok: boolean; output: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<LiveState>({ connected: false });
  const [openWithLive, setOpenWithLive] = useState(true);
  useEffect(() => {
    void window.audial.findLive().then(setApps);
    void window.audial.liveState().then(setLive);
    void window.audial.getSettings().then((s) => { setOpenWithLive(s.openWithLive); void window.audial.setOpenWithLive(s.openWithLive); });
    return window.audial.onLiveState(setLive);
  }, []);
  const doInstall = async () => { setBusy(true); setInstall(await window.audial.installSurface()); setBusy(false); };
  const newest = apps?.[0];
  return (
    <section className="step">
      <h2>Connect Ableton Live</h2>
      <p>{apps === null ? "Looking for Ableton Live…" : newest ? `Found ${newest.name} ${newest.version}.` : (navigator.platform.startsWith("Win") ? "Ableton Live wasn't found in Program Files or ProgramData." : "Ableton Live wasn't found in Applications.")}</p>
      <button className="btn-run" disabled={busy} onClick={() => void doInstall()}>Install Audial control surface</button>
      {install && (install.ok ? <p className="ok"><Icon name="check" size={14} /> Control surface installed</p> : <p className="bad">Couldn't install it: {install.output}</p>)}
      <ol className="checklist">
        <li>If Live is open, save your set and quit Live, then open it again.</li>
        <li>In Live, open <b>Settings</b> ({KEYS.liveSettings}) → <b>Link, Tempo &amp; MIDI</b>.</li>
        <li>Under <b>Control Surface</b>, pick an empty row and choose <b>Audial</b>. Close Settings.</li>
      </ol>
      <p className={live.connected ? "ok" : "muted"} data-testid="live-indicator">
        <span className={`status-dot${live.connected ? " ok" : " off"}`} aria-hidden /> {live.connected ? `Connected to Live ${live.liveVersion ?? ""}`.trim() : "Waiting for Live…"}
      </p>
      <label className="check">
        <input type="checkbox" checked={openWithLive} onChange={(e) => { setOpenWithLive(e.target.checked); void window.audial.setOpenWithLive(e.target.checked); }} />
        Open {APP_NAME} when Live starts
      </label>
      <div className="row"><button className={live.connected ? "btn-run" : "btn-quiet"} onClick={onNext}>Continue</button></div>
    </section>
  );
}

function AudialStep({ onNext }: { onNext: () => void }) {
  const [st, setSt] = useState<AudialStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [warm, setWarm] = useState<"working" | "ready" | string>("working");
  useEffect(() => {
    void window.audial.audialStatus().then(setSt);
    void window.audial.audialWarmUp().then((r) => setWarm(r.ok ? "ready" : r.error ?? "failed"));
  }, []);
  const signIn = async () => { setBusy(true); setSt(await window.audial.audialSignIn()); setBusy(false); };
  return (
    <section className="step">
      <h2>Add Audial: stems, Resynth presets, transcription and more</h2>
      <p>Everything else in this app is free. Audial's tools need an Audial plan.</p>
      {st?.signedIn ? <p className={st.subscribed === false ? "warn" : "ok"}>{audialLine(st)}</p> : (
        <button className="btn-run" disabled={busy} onClick={() => void signIn()}>{busy ? "Waiting for your browser…" : "Sign in to Audial"}</button>
      )}
      <AudialCode />
      {st && !st.signedIn && st.error && st.error !== "cancelled" && <p className="bad">{st.error === "signed-out" ? "That sign-in no longer works. Sign in again." : st.error}</p>}
      {st?.signedIn && st.subscribed === false && (
        <button className="btn-quiet" onClick={() => void window.audial.openExternal(siteLink("/pricing", "first-run"))}>See plans</button>
      )}
      <p className="muted small">{warm === "working" ? "Preparing Audial tools…" : warm === "ready" ? "Audial tools ready." : `Couldn't prepare the tools yet (${warm}). They'll be fetched when the assistant starts.`}</p>
      <div className="row">
        {st?.signedIn ? <button className="btn-run" onClick={onNext}>Continue</button> : <button className="btn-quiet" onClick={onNext}>Skip for now</button>}
      </div>
    </section>
  );
}

function FreedomStep({ onDone }: { onDone: () => void }) {
  const [freedom, setFreedom] = useState<Freedom>("free");
  const labels = window.audial.freedomLabels;
  const go = async () => { await window.audial.saveSettings({ freedom }); await window.audial.startSession(); onDone(); };
  return (
    <section className="step">
      <h2>How should the assistant change your set?</h2>
      {(Object.keys(labels) as Freedom[]).map((f) => (
        <label key={f} className="radio">
          <input type="radio" name="freedom" checked={freedom === f} onChange={() => setFreedom(f)} /> {labels[f]}
        </label>
      ))}
      <p className="muted small">This covers changes in Live and Audial's tools. Shell commands and file edits keep the assistant's own questions.</p>
      <div className="row"><button className="btn-run" onClick={() => void go()}>Start making music</button></div>
    </section>
  );
}
