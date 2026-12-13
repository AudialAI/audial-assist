// The files a reply names (a Resynth preset, its renders, an export) as chips under it: drag one onto a plug-in's
// window (Live can't load a plug-in's own preset files) or into Live; click one to show it in Finder.
import { memo, useEffect, useMemo, useState } from "react";
import type { ChatPart } from "../../shared/chat";
import { replyFiles, type FileKind, type ReplyFile } from "../../shared/files";
import { KEYS } from "../keys";
import { Icon } from "../icons/Icon";
import type { IconName } from "../icons/paths";

const ICON: Record<FileKind, IconName> = { preset: "sliders", audio: "music", midi: "piano" };
const base = (p: string) => p.split(/[\\/]/).pop() || p;

export const ReplyFiles = memo(function ReplyFiles({ parts }: { parts: ChatPart[] }) {
  const named = useMemo(() => replyFiles(parts), [parts]);
  const key = named.join("\n"); // changes only when a new path appears, not with every streamed word
  const [files, setFiles] = useState<ReplyFile[]>([]);
  useEffect(() => {
    if (!named.length) { setFiles([]); return; }
    let live = true;
    const t = setTimeout(() => {
      void window.audial.replyFiles(named).then((f) => { if (live) setFiles(f); }).catch(() => {});
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!files.length) return null;
  return (
    <div className="reply-files" data-testid="reply-files">
      <span className="reply-files-hint">Drag onto a plug-in or into Live:</span>
      {files.map((f) => (
        <button key={f.path} className="reply-file" draggable data-testid="reply-file"
          title={`${f.path}\nDrag it onto a plug-in's window or into Live. Click to show it in ${KEYS.files}.`}
          onDragStart={(e) => { e.preventDefault(); window.audial.dragFile(f.path); }}
          onClick={() => void window.audial.revealFile(f.path)}>
          <Icon name={ICON[f.kind]} size={14} /> <span className="file-name">{base(f.path)}</span>
        </button>
      ))}
    </div>
  );
});
