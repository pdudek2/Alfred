import { useEffect, useRef, useState } from "react";
import { PDF_PATH } from "../../shared/workspace-ipc";
import { getDesktopWorkspaceApi } from "../desktop-api";
import { beforeAfterPartner, pixelDiff } from "../file-compare";
import { fileName, type PanelFile } from "../page-panel-state";
import { takeWaitingFocus } from "./panel-focus";

type CompareMode = "slider" | "side" | "diff";
type Shown = { url: string } | { error: string };

const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
// The Failed colour, which marks what changed.
const CHANGED_MARK: [number, number, number] = [242, 139, 130];

/**
 * A blob URL of the file's bytes, typed by its extension and never by its content, or why there is none. A new
 * `revision` reads the file again; the old URL stays until a changed file replaces it.
 */
function useFileUrl(file: PanelFile, revision: string): Shown | undefined {
  const key = `${file.cwd}\n${file.path}`;
  const [loaded, setLoaded] = useState<{ key: string; shown: Shown } | null>(null);
  const held = useRef<{ key: string; url: string; modifiedAt: number } | null>(null);
  useEffect(() => {
    let current = true;
    const type = TYPES[file.path.split(".").at(-1)!.toLowerCase()];
    void getDesktopWorkspaceApi()?.readFile({ path: file.path, cwd: file.cwd })
      .catch(() => ({ ok: false as const, error: "File does not exist." }))
      .then((result) => {
        if (!current) return;
        const previous = held.current;
        if (result.ok && previous?.key === key && previous.modifiedAt === result.modifiedAt) return;
        held.current = result.ok && type
          ? { key, url: URL.createObjectURL(new Blob([result.bytes], { type })), modifiedAt: result.modifiedAt } : null;
        setLoaded({ key, shown: held.current ?? { error: result.ok ? "This file type cannot be shown." : result.error } });
        if (previous) URL.revokeObjectURL(previous.url);
      });
    return () => {
      current = false;
    };
  }, [file.cwd, file.path, key, revision]);
  useEffect(() => () => {
    if (held.current) URL.revokeObjectURL(held.current.url);
    held.current = null;
  }, []);
  return loaded?.key === key ? loaded.shown : undefined;
}

function Missing({ file, error }: { file: PanelFile; error: string }) {
  return <p className="page-panel-missing" role="status"><strong>{fileName(file.path)}</strong> {error}</p>;
}

/** An image or PDF a terminal linked to, beside the terminal. Images can be compared with another in their folder. */
export function FileView({ file, revision }: { file: PanelFile; revision: string }) {
  const shown = useFileUrl(file, revision);
  const name = fileName(file.path);
  if (!shown) return null;
  if ("error" in shown) return <Missing file={file} error={shown.error} />;
  // The viewer is Chromium's own: pages, thumbnails and zoom.
  if (PDF_PATH.test(file.path)) return <iframe className="file-view-pdf" title={name} src={shown.url} />;
  return <ImageView key={`${file.cwd}\n${file.path}`} file={file} url={shown.url} revision={revision} />;
}

function ImageView({ file, url, revision }: { file: PanelFile; url: string; revision: string }) {
  const imageRef = useRef<HTMLButtonElement | null>(null);
  const [siblings, setSiblings] = useState<string[]>([]);
  const [comparing, setComparing] = useState(false);
  const [other, setOther] = useState<string | null>(null);
  const [mode, setMode] = useState<CompareMode>("slider");
  const [actualSize, setActualSize] = useState(false);
  const name = fileName(file.path);

  useEffect(() => takeWaitingFocus(imageRef.current), []);
  useEffect(() => {
    let current = true;
    void getDesktopWorkspaceApi()?.imageSiblings({ path: file.path, cwd: file.cwd })
      .catch(() => ({ ok: false as const }))
      .then((result) => {
        if (current && result.ok) setSiblings(result.images);
      });
    return () => {
      current = false;
    };
  }, [file.cwd, file.path, revision]);

  const self = siblings.find((path) => fileName(path) === name) ?? null;
  const others = siblings.filter((path) => path !== self);
  const pair = self ? beforeAfterPartner(self, siblings) : null;
  const partner = pair ? (pair.before === self ? pair.after : pair.before) : null;
  const chosen = other ?? partner ?? others[0] ?? null;
  // A before/after pair keeps its order; any other image counts as before, this one as after.
  const ordered = chosen === null ? null : pair && chosen === partner ? pair : { before: chosen, after: self ?? file.path };

  return (
    <div className="file-view">
      <div className="file-view-bar">
        <div className="file-view-segmented" role="group" aria-label="Image view">
          <button type="button" aria-pressed={!comparing} onClick={() => setComparing(false)}>Image</button>
          <button type="button" aria-pressed={comparing} disabled={others.length === 0} onClick={() => setComparing(true)}>Compare</button>
        </div>
        {comparing && chosen && (
          <>
            <label className="file-view-select">
              <span>with</span>
              <select aria-label="Compare with" value={chosen} onChange={(event) => setOther(event.target.value)}>
                {others.map((path) => <option key={path} value={path}>{fileName(path)}</option>)}
              </select>
            </label>
            <div className="file-view-segmented" role="group" aria-label="Compare mode">
              {(["slider", "side", "diff"] as const).map((value) => (
                <button key={value} type="button" aria-pressed={mode === value} onClick={() => setMode(value)}>
                  {value === "slider" ? "Slider" : value === "side" ? "Side by side" : "Diff"}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      {comparing && ordered
        ? <Compare before={{ path: ordered.before, cwd: file.cwd }} after={{ path: ordered.after, cwd: file.cwd }} mode={mode} revision={revision} />
        : (
          <button
            ref={imageRef}
            type="button"
            className={actualSize ? "file-view-image actual" : "file-view-image"}
            aria-label={actualSize ? `${name}, actual size; click to fit` : `${name}, fitted; click for actual size`}
            onClick={() => setActualSize((value) => !value)}
          >
            <img src={url} alt="" />
          </button>
        )}
    </div>
  );
}

function Compare({ before, after, mode, revision }: { before: PanelFile; after: PanelFile; mode: CompareMode; revision: string }) {
  const beforeShown = useFileUrl(before, revision);
  const afterShown = useFileUrl(after, revision);
  const [divider, setDivider] = useState(50);
  if (!beforeShown || !afterShown) return null;
  if ("error" in beforeShown) return <Missing file={before} error={beforeShown.error} />;
  if ("error" in afterShown) return <Missing file={after} error={afterShown.error} />;
  const beforeUrl = beforeShown.url;
  const afterUrl = afterShown.url;
  const labels = (
    <>
      <span className="file-view-tag before">before · {fileName(before.path)}</span>
      <span className="file-view-tag after">after · {fileName(after.path)}</span>
    </>
  );
  if (mode === "side") {
    return (
      <div className="file-view-side">
        <figure><img src={beforeUrl} alt="" /><figcaption>before · {fileName(before.path)}</figcaption></figure>
        <figure><img src={afterUrl} alt="" /><figcaption>after · {fileName(after.path)}</figcaption></figure>
      </div>
    );
  }
  if (mode === "diff") return <Diff beforeUrl={beforeUrl} afterUrl={afterUrl} />;
  return (
    <div className="file-view-slider">
      <div className="file-view-stack">
        <img src={afterUrl} alt="" />
        <img src={beforeUrl} alt="" style={{ clipPath: `inset(0 ${100 - divider}% 0 0)` }} />
        <span className="file-view-divider" style={{ left: `${divider}%` }} aria-hidden="true" />
        {labels}
      </div>
      <input
        type="range"
        min={0}
        max={100}
        value={divider}
        aria-label="Before and after divider"
        onChange={(event) => setDivider(Number(event.target.value))}
      />
    </div>
  );
}

function Diff({ beforeUrl, afterUrl }: { beforeUrl: string; afterUrl: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [result, setResult] = useState<{ changed: number; total: number; sizes: string | null } | "failed" | null>(null);
  useEffect(() => {
    let current = true;
    const pixels = async (url: string) => {
      const bitmap = await createImageBitmap(await (await fetch(url)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, bitmap.width, bitmap.height);
    };
    void Promise.all([pixels(beforeUrl), pixels(afterUrl)]).then(([before, after]) => {
      const canvas = canvasRef.current;
      if (!current || !canvas) return;
      const diff = pixelDiff(before, after, CHANGED_MARK);
      canvas.width = diff.image.width;
      canvas.height = diff.image.height;
      canvas.getContext("2d")?.putImageData(diff.image, 0, 0);
      const sizes = before.width === after.width && before.height === after.height
        ? null : `Sizes differ: ${before.width} × ${before.height} and ${after.width} × ${after.height}, compared from the top left.`;
      setResult({ changed: diff.changed, total: diff.total, sizes });
    }, () => current && setResult("failed"));
    return () => {
      current = false;
    };
  }, [afterUrl, beforeUrl]);
  if (result === "failed") return <p className="page-panel-missing" role="status">These images cannot be compared.</p>;
  return (
    <div className="file-view-diff">
      <p role="status">
        {result === null ? "Comparing…" : result.changed === 0
          ? "The images are identical."
          : `${formatShare(result.changed / result.total)} of pixels differ, shown in red.`}
        {result?.sizes ? ` ${result.sizes}` : ""}
      </p>
      <canvas ref={canvasRef} aria-label="Pixels that differ" role="img" />
    </div>
  );
}

function formatShare(share: number): string {
  return share < 0.001 ? "Under 0.1%" : `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`;
}
