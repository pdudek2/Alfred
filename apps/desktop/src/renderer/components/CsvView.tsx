import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { ChevronRight, X } from "lucide-react";
import { dragContext } from "../context-drag";
import { getDesktopWorkspaceApi } from "../desktop-api";
import { droppedPathsText } from "../dropped-paths";
import { fileName, filePathOf, type CsvViewState, type PanelFile } from "../page-panel-state";
import { CodeView } from "./CodeView";
import { csvRowText, parseCsv, type CsvTable } from "./csv-table";
import { takeWaitingFocus } from "./panel-focus";
import "./csv-view.css";

export const CSV_VIEW_START: CsvViewState = { raw: false, selected: null };

// The heights csv-view.css gives a row and the sticky header; the rendered window is placed by them.
const ROW_HEIGHT = 38;
const HEAD_HEIGHT = 38;
// The rendered window moves in steps of this many rows and reaches one step past the view on either side.
const BLOCK = 16;
const MAX_COLUMNS = 100;
const MAX_CELL_TEXT = 300;
const PAGE_ROWS = 10;

type CsvViewProps = {
  file: PanelFile;
  folder: string;
  since: number | undefined;
  change: { additions: number; deletions: number } | undefined;
  revision: string;
  state: CsvViewState;
  onStateChange: (state: CsvViewState) => void;
  onPastePath: (path: string) => void;
  onPasteText: (text: string) => void;
};

/**
 * A CSV or TSV file as a read-only table, or as the code view shows it. One row can be selected and pasted at the
 * prompt. The agent's edit changes `change`, and the table then reads the file again, as it does for a new `revision`.
 * Mount one per file.
 */
export function CsvView({ file, folder, since, change, revision, state, onStateChange, onPastePath, onPasteText }: CsvViewProps) {
  const [loaded, setLoaded] = useState<{ text: string } | { error: string } | null>(null);
  const version = change ? `${change.additions}\n${change.deletions}` : "";
  useEffect(() => {
    let current = true;
    void getDesktopWorkspaceApi()?.readTextFile({ path: file.path, cwd: file.cwd })
      .catch(() => ({ ok: false as const, error: "File does not exist." }))
      .then((result) => {
        if (current) setLoaded(result.ok ? { text: result.text } : { error: result.error });
      });
    return () => {
      current = false;
    };
  }, [file.cwd, file.path, revision, version]);

  const text = loaded && "text" in loaded ? loaded.text : null;
  const parsed = useMemo(() => (text === null ? null : parseCsv(text, file.path)), [file.path, text]);
  const broken = parsed?.ok === false ? parsed.error : null;
  const table = parsed?.ok ? parsed : null;
  const raw = state.raw || broken !== null;
  const selected = table && state.selected !== null && state.selected < table.rows.length ? state.selected : null;

  const absolute = filePathOf(file);
  const root = `${folder.replace(/^\/private\//, "/").replace(/\/+$/, "")}/`;
  const relative = absolute.startsWith(root) ? absolute.slice(root.length) : absolute;

  return (
    <div className="csv-view">
      <div className="csv-view-modes" role="group" aria-label="Show as">
        <button type="button" aria-pressed={!raw} disabled={broken !== null} onClick={() => onStateChange({ ...state, raw: false })}>Table</button>
        <button type="button" aria-pressed={raw} onClick={() => onStateChange({ ...state, raw: true })}>Raw</button>
      </div>
      {raw ? <CodeView file={file} folder={folder} since={since} change={change} revision={revision} onPastePath={onPastePath} onPasteText={onPasteText} /> : (
        <>
          <div className="code-view-path" title={absolute}>
            <span className="code-view-folders">
              {relative.split("/").slice(0, -1).filter(Boolean).map((name, index) => (
                <span key={`${index}-${name}`} className="code-view-folder">
                  {index > 0 && <ChevronRight aria-hidden="true" size={11} />}
                  {name}
                </span>
              ))}
            </span>
          </div>
          {loaded && "error" in loaded && <p className="page-panel-missing" role="status"><strong>{fileName(file.path)}</strong> {loaded.error}</p>}
          {table && table.header.length === 0 && <p className="page-panel-missing" role="status"><strong>{fileName(file.path)}</strong> This file is empty</p>}
          {table && table.header.length > 0 && (
            <CsvGrid name={fileName(file.path)} table={table} selected={selected} onSelect={(index) => onStateChange({ ...state, selected: index })} />
          )}
        </>
      )}
      {broken !== null && <p className="csv-view-foot" role="status">Shown as raw text. {broken}</p>}
      {!raw && table && (
        <footer className="csv-view-foot">
          <span className="csv-view-size">{sizeLabel(table)}</span>
          <button type="button" title="Paste the file's path into the terminal, or drag it to another one"
            draggable onDragStart={event => dragContext(event, droppedPathsText([absolute]), { quote: false })} onClick={() => onPastePath(file.path)}>Paste path</button>
          {selected !== null && (
            <>
              <button type="button" title="Paste the row into the terminal, or drag it to another one"
                draggable onDragStart={event => dragContext(event, csvRowText(relative, table, selected))} onClick={() => onPasteText(csvRowText(relative, table, selected))}>
                Paste row {selected + 1}
              </button>
              <button type="button" className="csv-view-clear" aria-label="Clear row selection" title="Clear row selection" onClick={(event) => {
                // The button goes with the selection, so the keyboard returns to the table.
                event.currentTarget.closest(".csv-view")?.querySelector("table")?.focus();
                onStateChange({ ...state, selected: null });
              }}>
                <X aria-hidden="true" size={13} />
              </button>
            </>
          )}
        </footer>
      )}
    </div>
  );
}

function CsvGrid({ name, table, selected, onSelect }: { name: string; table: CsvTable; selected: number | null; onSelect: (index: number) => void }) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [block, setBlock] = useState(0);
  const [cursor, setCursor] = useState(selected);
  const { rows } = table;
  const header = table.header.slice(0, MAX_COLUMNS);
  const last = rows.length - 1;
  const active = cursor === null ? null : Math.min(cursor, last);
  // The panel is never taller than the window, so the window's height needs no measuring of its own.
  const rendered = Math.ceil(window.innerHeight / ROW_HEIGHT) + 3 * BLOCK;
  const first = Math.max(0, Math.min((block - 1) * BLOCK, rows.length - rendered));
  const end = Math.min(rows.length, first + rendered);

  const reveal = (index: number) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const top = index * ROW_HEIGHT;
    const room = scroller.clientHeight - HEAD_HEIGHT - ROW_HEIGHT;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top > scroller.scrollTop + room) scroller.scrollTop = top - room;
  };
  useLayoutEffect(() => {
    if (selected !== null) reveal(selected);
    takeWaitingFocus(scrollerRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a tab opened again shows its row once
  }, []);

  // The outlined row is the table's focus ring, so there is one, and in view, whenever the keyboard comes in.
  const onFocus = (event: FocusEvent) => {
    const row = active ?? Math.ceil((scrollerRef.current?.scrollTop ?? 0) / ROW_HEIGHT);
    setCursor(row);
    if (event.currentTarget.matches(":focus-visible")) reveal(row);
  };

  const onClick = (event: MouseEvent) => {
    const row = (event.target as Element).closest("tr[aria-selected]");
    if (!row) return;
    const index = Number(row.getAttribute("aria-rowindex")) - 2;
    setCursor(index);
    onSelect(index);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || last < 0) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (active !== null) onSelect(active);
      return;
    }
    const from = active ?? -1;
    const target = {
      ArrowDown: from + 1, ArrowUp: from - 1, PageDown: from + PAGE_ROWS, PageUp: from - PAGE_ROWS, Home: 0, End: last,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(target, last));
    setCursor(next);
    reveal(next);
  };

  const digits = Math.max(2, String(rows.length).length);
  const columns = table.widths.slice(0, MAX_COLUMNS).map((width) => Math.max(5, Math.min(width, 36)) + 1);
  const total = columns.reduce((sum, width) => sum + width, digits);

  return (
    <div
      ref={scrollerRef}
      className="csv-view-scroll"
      onScroll={(event) => {
        const next = Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT / BLOCK);
        // React would render after this frame is painted, and a dragged scrollbar would flash an empty table.
        if (next !== block) flushSync(() => setBlock(next));
      }}
    >
      <table
        role="grid"
        aria-label={name}
        aria-rowcount={rows.length + 1}
        aria-colcount={table.header.length + 1}
        aria-activedescendant={active !== null && active >= first && active < end ? rowId(active) : undefined}
        tabIndex={rows.length > 0 ? 0 : -1}
        style={{ width: `max(100%, calc(${total}ch + ${(columns.length + 1) * 24}px))` }}
        onFocus={onFocus}
        onKeyDown={onKeyDown}
      >
        <colgroup>
          <col style={{ width: `calc(${digits}ch + 24px)` }} />
          {columns.map((width, column) => <col key={column} style={{ width: `calc(${width}ch + 24px)` }} />)}
        </colgroup>
        <thead>
          <tr aria-rowindex={1}>
            <th scope="col" aria-label="Row">#</th>
            {header.map((title, column) => (
              <th key={column} scope="col" data-numeric={table.numeric[column] || undefined} title={title}>{title.slice(0, MAX_CELL_TEXT)}</th>
            ))}
          </tr>
        </thead>
        <tbody onClick={onClick}>
          {first > 0 && <tr aria-hidden="true" className="csv-view-gap" style={{ height: first * ROW_HEIGHT }} />}
          {rows.slice(first, end).map((row, offset) => (
            <CsvRow
              key={first + offset}
              index={first + offset}
              row={row}
              numeric={table.numeric}
              columns={header.length}
              selected={first + offset === selected}
              active={first + offset === active}
            />
          ))}
          {end < rows.length && <tr aria-hidden="true" className="csv-view-gap" style={{ height: (rows.length - end) * ROW_HEIGHT }} />}
        </tbody>
      </table>
    </div>
  );
}

const CsvRow = memo(function CsvRow({ index, row, numeric, columns, selected, active }: {
  index: number;
  row: string[];
  numeric: boolean[];
  columns: number;
  selected: boolean;
  active: boolean;
}) {
  return (
    <tr id={rowId(index)} aria-rowindex={index + 2} aria-selected={selected} data-active={active || undefined}>
      <th scope="row">{index + 1}</th>
      {Array.from({ length: columns }, (_, column) => {
        const value = row[column] ?? "";
        return <td key={column} data-numeric={numeric[column] || undefined} title={value || undefined}>{value.slice(0, MAX_CELL_TEXT)}</td>;
      })}
    </tr>
  );
});

function rowId(index: number): string {
  return `csv-row-${index}`;
}

function sizeLabel({ rows, header }: CsvTable): string {
  const count = `${rows.length.toLocaleString("en-US")} ${rows.length === 1 ? "row" : "rows"}`;
  return header.length > MAX_COLUMNS ? `${count}, first ${MAX_COLUMNS} of ${header.length.toLocaleString("en-US")} columns` : count;
}
