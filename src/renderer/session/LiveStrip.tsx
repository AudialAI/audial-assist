import { useState } from "react";
import { APP_NAME, siteLink } from "../../shared/brand";
import type { LiveState } from "../../shared/types";
import { Logo } from "../chat/Logo";
import { KEYS } from "../keys";
import { Icon } from "../icons/Icon";

const num = (x: number) => String(Number(x.toFixed(2)));

export interface PanelControl { open: boolean; notices: number; toggle: () => void }

/** The side panel's toggle, at the strip's right end: it hides the panel to the right and brings it back. */
function PanelToggle({ panel }: { panel: PanelControl }) {
  const n = panel.notices;
  const label = panel.open ? "Hide side panel" : n > 0 ? `Show side panel (${n} notice${n === 1 ? "" : "s"})` : "Show side panel";
  return (
    <button className="btn-square panel-toggle" aria-label={label} title={label} aria-expanded={panel.open} aria-controls="side-panel" onClick={panel.toggle}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden focusable="false">
        <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" />
        <path d="M10 2.5v11" stroke="currentColor" />
        {panel.open && <rect x="10" y="3" width="4" height="10" rx="1.2" fill="currentColor" opacity=".55" />}
      </svg>
      {!panel.open && n > 0 && <span className="dot" aria-hidden />}
    </button>
  );
}

const SITE_LINK = siteLink("/", "header-logo");

/** The Audial logo, always at the strip's left end: it opens audialmusic.ai in the browser; its tooltip has the version. */
function Brand() {
  const name = `${APP_NAME} ${__APP_VERSION__}`;
  return (
    <a className="brand" data-testid="brand" href={SITE_LINK} title={`${name} · audialmusic.ai`} aria-label={`${name}: open audialmusic.ai`}
      onClick={(e) => { e.preventDefault(); void window.audial.openExternal(SITE_LINK); }}>
      <Logo size={18} />
    </a>
  );
}

export function LiveStrip({ live, nudgeSave, panel, onNewChat, onSwitch, onHelp, onSettings }: {
  live: LiveState; nudgeSave: boolean; panel: PanelControl; onNewChat: () => void; onSwitch: () => void; onHelp: () => void;
  onSettings: () => void;
}) {
  const [fix, setFix] = useState(false);
  if (!live.connected) {
    return (
      <header className="strip bad" data-testid="live-strip">
        <div className="strip-row">
          <Brand />
          <div className="strip-info">
            <span><span className="status-dot bad" aria-hidden /> Live isn't connected</span>
            <button className="btn-quiet" onClick={() => setFix(!fix)}>Fix</button>
          </div>
          <button className="btn-quiet" onClick={onSwitch}>Switch AI</button>
          <button className="btn-quiet" onClick={onSettings}>Settings</button>
          <button className="btn-quiet" onClick={onHelp}>Help</button>
          <PanelToggle panel={panel} />
        </div>
        {fix && (
          <ol className="fix">
            <li>Open Ableton Live.</li>
            <li>In Live: Settings → Link, Tempo &amp; MIDI → Control Surface → choose <b>Audial</b>.</li>
            <li>Still red? Restart Live once (the control surface loads when Live starts).</li>
          </ol>
        )}
      </header>
    );
  }
  const t = live.selected_track;
  const c = live.detail_clip;
  const setName = live.name || "Untitled set";
  return (
    <header className="strip" data-testid="live-strip">
      {/* One line: long names are cut short with an ellipsis, in full on hover. */}
      <div className="strip-row">
        <Brand />
        <div className="strip-info">
          <Name className="set" testId="strip-set" text={setName} bold />
          {typeof live.tempo === "number" && <span className="fixed">{num(live.tempo)} BPM</span>}
          <span className="fixed"><Icon name={live.playing ? "play" : "square"} size={12} /> {live.playing ? "playing" : "stopped"}</span>
          {t && <Name testId="strip-track" text={`track: ${t.name}`} />}
          {c && <Name testId="strip-clip" text={`clip: ${c.name || "(unnamed)"}`} />}
        </div>
        <button className="btn-quiet" onClick={onNewChat}>New chat</button>
        <button className="btn-quiet" onClick={onSwitch}>Switch AI</button>
        <button className="btn-quiet" onClick={onSettings}>Settings</button>
        <button className="btn-quiet" onClick={onHelp}>Help</button>
        <PanelToggle panel={panel} />
      </div>
      {nudgeSave && <div className="nudge">Save your set in Live ({KEYS.liveSave}) to keep this chat with it.</div>}
    </header>
  );
}

/** A name in the strip: one line, cut short with an ellipsis when it doesn't fit, the whole of it in the tooltip. */
function Name({ text, testId, className, bold }: { text: string; testId: string; className?: string; bold?: boolean }) {
  const Tag = bold ? "b" : "span";
  return <Tag className={`name${bold ? "" : " muted"}${className ? ` ${className}` : ""}`} data-testid={testId} title={text}>{text}</Tag>;
}
