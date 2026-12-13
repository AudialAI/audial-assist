// One message: the producer's in a bubble on the right; the assistant's as formatted text on the left, with what
// it did (tool lines, folded into one tile when there are several in a row), what it asked (question cards) and how
// the reply ended, in the order it happened.
import { memo, useMemo, type MouseEvent } from "react";
import type { Attached } from "../../shared/attach";
import type { ChatDecision, ChatItem, ChatPart } from "../../shared/chat";
import { externalUrl, renderMarkdown } from "./markdown";
import { PermissionCard } from "./PermissionCard";
import { ReplyFiles } from "./ReplyFiles";
import { plainError } from "./plain";
import { stepRuns } from "./stepRuns";
import { Steps } from "./Steps";
import { ToolRow } from "./ToolRow";
import { Icon } from "../icons/Icon";
import type { IconName } from "../icons/paths";

export const fileName = (p: string) => p.split(/[\\/]/).pop() || p;
export const FILE_ICON: Record<Attached["kind"], IconName> = { audio: "music", midi: "piano", image: "image", folder: "folder", other: "fileText" };

/** Links never navigate the app's window: http(s) ones open in the browser, the rest do nothing. */
function openLink(e: MouseEvent<HTMLElement>): void {
  const a = (e.target as HTMLElement).closest?.("a");
  if (!a) return;
  e.preventDefault();
  const url = externalUrl(a.getAttribute("href"));
  if (url) void window.audial.openExternal(url);
}

const Markdown = memo(function Markdown({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return <div className="md" onClick={openLink} onAuxClick={openLink} dangerouslySetInnerHTML={{ __html: html }} />;
});

function Part({ part, onAnswer }: { part: ChatPart; onAnswer: (id: string, d: ChatDecision) => void }) {
  switch (part.kind) {
    case "text": return <Markdown text={part.text} />;
    case "thinking":
      return (
        <details className="thinking">
          <summary><Icon name="chevronRight" size={14} />Thought</summary>
          <div className="thinking-text">{part.text}</div>
        </details>
      );
    case "tool": return <ToolRow part={part} />;
    case "permission": return <PermissionCard part={part} onAnswer={onAnswer} />;
    case "error": return <div className="msg-error"><Icon name="alertTriangle" size={14} /> {plainError(part.text)}</div>;
    case "stopped": return <div className="msg-stopped">Stopped</div>;
  }
}

export const Message = memo(function Message({ item, agentName, replying, onAnswer }: {
  item: ChatItem; agentName: string; replying: boolean; onAnswer: (id: string, d: ChatDecision) => void;
}) {
  if (item.role === "user") {
    return (
      <div className="msg user" data-testid="msg-user">
        <div className="bubble">
          {item.files.length > 0 && (
            <div className="msg-files">
              {item.files.map((f) => (
                <span className="file-chip" key={f.path} title={f.path}><Icon name={FILE_ICON[f.kind]} size={14} /> <span className="file-name">{fileName(f.path)}</span></span>
              ))}
            </div>
          )}
          {item.text && <div className="msg-text">{item.text}</div>}
        </div>
      </div>
    );
  }
  return (
    <div className="msg assistant" data-testid="msg-assistant">
      <div className="msg-body">
        {stepRuns(item.parts).map((r) => r.kind === "steps"
          ? <Steps key={`steps:${r.id}`} parts={r.parts} renderPart={(p) => <Part part={p} onAnswer={onAnswer} />} />
          : <Part key={`${r.part.kind}:${r.part.id}`} part={r.part} onAnswer={onAnswer} />)}
        <ReplyFiles parts={item.parts} />
        {replying && <span className="typing" role="status" aria-label={`${agentName} is replying`}><i /><i /><i /></span>}
      </div>
    </div>
  );
});
