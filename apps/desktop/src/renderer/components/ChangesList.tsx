import type { TerminalFileChange } from "../../shared/terminal-ipc";
import { TabMark } from "./PagePanel";

/** The files the session's agent changed, the totals once on top; a row opens the file's code. */
export function ChangesList({ files, folder, onOpen }: { files: readonly TerminalFileChange[]; folder: string; onOpen: (path: string) => void }) {
  if (files.length === 0) return <p className="tools-empty">No changes in this session yet</p>;
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  return (
    <section className="changes-list" aria-label="Changed files">
      <p className="changes-total">
        <span>This session</span>
        <span className="details-file-counts">
          {additions > 0 && <span className="details-additions">+{additions}</span>}
          {deletions > 0 && <span className="details-deletions">−{deletions}</span>}
        </span>
      </p>
      <ul className="details-file-list">
        {files.map((file) => {
          // macOS names temp folders both /var/… and /private/var/….
          const [inside, root] = [file.path, folder].map((item) => item.replace(/^\/private\//, "/"));
          const relative = inside!.startsWith(`${root}/`) ? inside!.slice(root!.length + 1) : file.path;
          return (
            <li key={file.path}>
              <button className="details-file-row" type="button" title={relative} onClick={() => onOpen(file.path)}>
                <TabMark tab={{ view: "code", path: file.path, cwd: folder }} />
                <span className="details-file-name">{relative.split("/").at(-1)}</span>
                <span className="details-file-folder">{relative.split("/").slice(0, -1).join("/")}</span>
                <span className="details-file-counts">
                  {file.additions > 0 && <span className="details-additions">+{file.additions}</span>}
                  {file.deletions > 0 && <span className="details-deletions">−{file.deletions}</span>}
                </span>
                <span className="file-tree-mark" data-mark={file.added ? "A" : "M"}>{file.added ? "A" : "M"}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
