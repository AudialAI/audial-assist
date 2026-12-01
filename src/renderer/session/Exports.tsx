import { useEffect, useState } from "react";
import { fileUrl } from "../../shared/fileurl";
import type { ExportFile } from "../../shared/types";
import { KEYS } from "../keys";

export function ExportPanel({ refreshKey }: { refreshKey: unknown }) {
  const [files, setFiles] = useState<ExportFile[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => void window.audial.exports().then((f) => { if (alive) setFiles(f); });
    load();
    const t = setInterval(load, 4000);
    return () => { alive = false; clearInterval(t); };
  }, [refreshKey]);
  if (!files.length) return <p className="muted small">Exports land in this set's exports folder.</p>;
  return (
    <div className="exports">
      {files.slice(0, 20).map((f) => (
        <div className="export" key={f.path}>
          <div className="small"><b>{f.name}</b></div>
          {f.kind === "audio" && <audio controls preload="none" src={fileUrl(f.path)} />}
          <button className="link" onClick={() => void window.audial.revealFile(f.path)}>{KEYS.files === "Finder" ? "Reveal in Finder" : "Show in File Explorer"}</button>
        </div>
      ))}
    </div>
  );
}
