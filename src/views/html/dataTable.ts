import * as vscode from "vscode";

/**
 * A self-contained webview data table — the single engine behind every result set in
 * the extension: finite, fully-loaded listings (MTIs, locks…) and server-paged, optionally
 * editable SQL query results alike. Every capability beyond the base grid is opt-in through
 * {@link DataTableOptions}. Kept free of Db2-specific dependencies so it can move into Core.
 */

// Inlined as raw source by webpack (see webpack.config.js) and dropped into a
// <script type="module"> tag. Requiring it here resolves to the same module
// wherever else it is required, so it is only bundled once.
const webComponents: string = require(`@vscode-elements/elements/dist/bundled.js`);

export interface DataTableColumn<T> {
  /** Stable id, used for the sort state, the editable-cell column match, and nothing the user sees */
  id: string;
  /** Header label */
  title: string;
  /** Plain text value for a row — used for display, search and sorting */
  value: (row: T) => string | number | null | undefined;
  /** Optional rich HTML for the cell body. Trusted: it is not escaped. Not editable even when `updatable` is set. */
  html?: (row: T) => string;
  /**
   * Explicit CSS grid track for this column (`"200px"`, `"minmax(80px, 1fr)"`…).
   * Defaults to `max-content` so the column is exactly as wide as its content.
   */
  width?: string;
  align?: "left" | "right" | "center";
  /** Include this column's text when matching the search box (default true) */
  searchable?: boolean;
  /** Allow clicking the header to sort by this column (default true). Ignored when `streaming` is set. */
  sortable?: boolean;
  /** Native tooltip shown on the header cell, e.g. a SQL type description */
  headerTooltip?: string;
  /** Label/value pairs shown in a hover table on the header cell, instead of `headerTooltip` */
  headerDetails?: [string, string][];
}

/** Right-click row action: contribute a `webview/context` command with `when: webviewSection == dtRow && dtAction_<id>` that calls {@link runDataTableRowAction} */
export interface DataTableRowAction<T> {
  id: string;
  /** Return false to hide this action for a given row (default: always shown) */
  when?: (row: T) => boolean;
  /** Also run on a double click on the row. When several are shown on a row, the first one wins. */
  primary?: boolean;
  /**
   * Ends, deletes or drops something. Never run by a double click, even when marked primary.
   * Its `webview/context` entry belongs in the `9_destructive` group, which VS Code sets
   * apart from the other actions with a separator.
   */
  destructive?: boolean;
}

/** A column an updatable table can edit in place */
export interface BasicColumn {
  name: string;
  useInWhere: boolean;
  jsType: "number" | "asString";
  isNullable: boolean;
  maxInputLength?: number;
  /** False for a column the database fills in (RRN, identity): a new row leaves it out of the `INSERT`. Default true. */
  insertable?: boolean;
}

/** Describes an updatable query result: the table an edited cell or a new row writes back to, and how */
export interface UpdatableInfo {
  table: string;
  columns: BasicColumn[];
}

export interface DataTableOptions<T> {
  /** Title text shown in the toolbar. Omit (with `search: false`) to hide the toolbar entirely. */
  title?: string;
  /** Static text, or a function of (rows shown, rows total) rebuilt as the user searches. Ignored when `streaming`. */
  subtitle?: string | ((shown: number, total: number) => string);
  columns: DataTableColumn<T>[];
  rows: T[];
  actions?: DataTableRowAction<T>[];
  /** Rows per page. 0 disables pagination. Default 100. Forced to 0 when `streaming`. */
  pageSize?: number;
  /** Show the search box (default true). Set false to drop it (and, with an empty `title`, the whole toolbar). */
  search?: boolean;
  searchPlaceholder?: string;
  /** Shown when there are no rows at all, or the search matches nothing */
  emptyMessage?: string;
  /** Replaces `emptyMessage` when there are no rows at all */
  noRowsMessage?: string;
  /** Initial sort. Omit to keep the natural order of `rows`. With `serverQuery` it only marks the sorted column. */
  sort?: { columnId: string; direction?: "asc" | "desc" };
  /** Text the search box starts with — used when the table is re-opened elsewhere */
  initialQuery?: string;
  /**
   * Show a button beside the search box that moves the table into an editor tab.
   * Only makes sense when the table is hosted in a view; default false. Forced off when `streaming`.
   */
  openInEditor?: boolean;
  /**
   * Server-paged mode: `rows` is just the current page, more pages arrive via
   * {@link appendDataTableRows} and auto-load on scroll. Client-side sort/pagination are
   * disabled (meaningless over an unknown-total, partially-loaded set).
   */
  streaming?: boolean;
  /** With `streaming: true` — the first rows are pushed with {@link appendDataTableRows}, so the table must not ask for them itself */
  awaitingRows?: boolean;
  /** With `streaming: true` — routes sort/search through `handlers.onSortChange`/`onSearchChange` instead of disabling them, so the caller can re-run the query server-side */
  serverQuery?: boolean;
  /** Enables click-to-edit cells that write back with an `UPDATE ... WHERE ...` statement, and new rows written with an `INSERT` (see {@link requestDataTableAddRow}) */
  updatable?: UpdatableInfo;
  /** Enables drag-to-resize column headers (and a double-click to reset a column to its natural width) */
  resizable?: boolean;
  /** Only with `resizable: true` — caps every column's initial width (still user-adjustable by drag) */
  collapsedInitialWidth?: string;
  /** Shows an in-webview Cancel button while `loadingText` is showing; posts to `handlers.onCancel` */
  cancellable?: boolean;
  /** Spinner + text shown until the first page of data arrives (streaming) or the table is rendered (static, if set) */
  loadingText?: string;
  /** Text always shown in the info popup */
  info?: string;
}

/** What the user is currently looking at — carried over when the table moves to the editor */
export interface DataTableViewState {
  /** Text in the search box */
  query: string;
  /** Column the table is sorted by, if any */
  sort?: { columnId: string; direction: "asc" | "desc" };
}

export interface DataTableRowActionContext {
  removeRow(): void;
}

export interface DataTableHandlers<T> {
  /** Fired when the user picks a row action from the context menu, or double-clicks a row with a primary one */
  onAction?: (actionId: string, row: T, table: DataTableRowActionContext) => void | Promise<void>;
  /**
   * Fired when the user clicks the "move to editor" button, or the host asks for it with
   * {@link requestDataTableOpenInEditor}, with the state the table is in.
   */
  onOpenInEditor?: (state: DataTableViewState) => void | Promise<void>;
  /** Fired when a `streaming` table wants its next page (scrolled to bottom, or a caller-driven "load more"/"load all") */
  onFetchMore?: (params: { allRows: boolean; queryId?: string }) => void | Promise<void>;
  /** `serverQuery` only — fired when the user clicks a sortable column header; `undefined` removes the sort */
  onSortChange?: (sort: { columnId: string; direction: "asc" | "desc" } | undefined) => void | Promise<void>;
  /** `serverQuery` only — fired (debounced) when the search box's text changes */
  onSearchChange?: (params: { query: string }) => void | Promise<void>;
  /** Fired when the user finishes editing an updatable cell. `cell` locates the edit in `rows` (by index and column id) with its new value. */
  onCellUpdate?: (params: { id: number; statement: string; bindings: (string | number)[]; cell?: { row: number; column: string; value: string | number | null } }) => void | Promise<void>;
  /** Fired when the user confirms a new row of an updatable table. Answer with {@link postDataTableInsertResponse}. */
  onRowInsert?: (params: { id: number; statement: string; bindings: (string | number)[] }) => void | Promise<void>;
  /** Fired when the user clicks the in-webview Cancel button (see `cancellable`) */
  onCancel?: () => void | Promise<void>;
}

const escapeHtml = (value: unknown): string =>
  String(value ?? ``).replace(/[&<>"']/g, ch => ({
    "&": `&amp;`,
    "<": `&lt;`,
    ">": `&gt;`,
    '"': `&quot;`,
    "'": `&#39;`,
  }[ch] as string));

/** Formats a cell value (pretty-printing JSON-looking strings); wraps it in `.dt-hoverable` when `wrapEditable` so the click-to-edit logic can find it */
function formatCellValue(value: string | number | null | undefined, wrapEditable: boolean): string {
  if (value === null || value === undefined) {
    return wrapEditable
      ? `<div class="dt-hoverable dt-null" contenteditable="false">null</div>`
      : `<span class="dt-null">null</span>`;
  }

  const str = String(value);
  const trimmed = str.trim();
  const looksJson =
    (trimmed.startsWith(`{`) && trimmed.endsWith(`}`)) ||
    (trimmed.startsWith(`[`) && trimmed.endsWith(`]`));

  if (looksJson) {
    try {
      const pretty = escapeHtml(JSON.stringify(JSON.parse(trimmed), null, 2));
      return wrapEditable
        ? `<div class="dt-hoverable dt-json" contenteditable="false">${pretty}</div>`
        : `<span class="dt-json">${pretty}</span>`;
    } catch {
      // Not actually JSON — fall through to plain text
    }
  }

  const escaped = escapeHtml(str);
  return wrapEditable
    ? `<div class="dt-hoverable" contenteditable="false">${escaped}</div>`
    : escaped;
}

interface WireColumn {
  id: string;
  title: string;
  track: string;
  align: "left" | "right" | "center";
  sortable: boolean;
  tooltip: string;
  details: [string, string][];
}

interface WireRow {
  /** Original index — travels with the row through filter/sort/paginate, and identifies it to the extension */
  i: number;
  /** Display HTML per column */
  c: string[];
  /** Lowercased searchable text, pre-joined */
  s: string;
  /** Raw sort keys per column */
  k: (string | number)[];
  /** Ids of the actions enabled for this row */
  a: string[];
  /** Id of the action a double click runs, if any */
  p?: string;
}

function toWireColumns<T>(columns: DataTableColumn<T>[], streaming: boolean, serverQuery: boolean): WireColumn[] {
  return columns.map(col => ({
    id: col.id,
    title: col.title,
    track: col.width ?? `max-content`,
    align: col.align ?? `left`,
    sortable: streaming && !serverQuery ? false : col.sortable !== false,
    tooltip: col.headerDetails?.length ? `` : col.headerTooltip ?? ``,
    details: col.headerDetails ?? [],
  }));
}

/** Structured values (e.g. an ARRAY column, which the driver returns as an object) become JSON text instead of `[object Object]` */
function plainValue(value: unknown): string | number | null | undefined {
  if (value === null || value === undefined) return value as null | undefined;
  if (typeof value === `string` || typeof value === `number`) return value;
  if (typeof value === `object`) {
    try {
      return JSON.stringify(value);
    } catch {
      // Circular or otherwise unserialisable — fall through to String()
    }
  }
  return String(value);
}

function rowToWire<T>(
  row: T,
  i: number,
  columns: DataTableColumn<T>[],
  actions: DataTableRowAction<T>[],
  wrapEditable: boolean,
): WireRow {
  const rawValues = columns.map(col => plainValue(col.value(row)));
  const cells = columns.map((col, c) =>
    col.html ? col.html(row) : formatCellValue(rawValues[c], wrapEditable),
  );
  const searchText = columns
    .map((col, c) => (col.searchable === false ? `` : String(rawValues[c] ?? ``)))
    .join(` `)
    .toLowerCase();
  const sortKeys = rawValues.map(v => (typeof v === `number` ? v : String(v ?? ``)));
  const enabled = actions.filter(action => !action.when || action.when(row));
  // A double click is too easy to do by accident for an action that cannot be undone
  const primary = enabled.find(action => action.primary && !action.destructive);

  return { i, c: cells, s: searchText, k: sortKeys, a: enabled.map(a => a.id), p: primary?.id };
}

/** Keeps every render unique: VS Code ignores assigning a webview the html it already has */
let renderCount = 0;

function toWire<T>(options: DataTableOptions<T>, tableId: string) {
  const columns = options.columns;
  const actions = options.actions ?? [];
  const streaming = options.streaming === true;
  const serverQuery = streaming && options.serverQuery === true;
  const wrapEditable = options.updatable !== undefined;

  const wireColumns = toWireColumns(columns, streaming, serverQuery);
  const wireRows = options.rows.map((row, i) => rowToWire(row, i, columns, actions, wrapEditable));

  let initialSort = -1;
  let initialDir: "asc" | "desc" = `asc`;
  if (options.sort && (!streaming || serverQuery)) {
    initialSort = columns.findIndex(col => col.id === options.sort!.columnId);
    initialDir = options.sort.direction ?? `asc`;
  }

  return {
    tableId,
    renderId: ++renderCount,
    title: options.title ?? ``,
    subtitleTemplate: typeof options.subtitle === `string` ? options.subtitle : null,
    hasSubtitleFn: typeof options.subtitle === `function`,
    columns: wireColumns,
    rows: wireRows,
    pageSize: streaming ? 0 : (options.pageSize ?? 100),
    search: options.search !== false,
    searchPlaceholder: options.searchPlaceholder ?? `Search…`,
    emptyMessage: options.emptyMessage ?? `Nothing to show.`,
    noRowsMessage: options.noRowsMessage ?? null,
    initialSort,
    initialDir,
    initialQuery: options.initialQuery ?? ``,
    canOpenInEditor: streaming ? false : options.openInEditor === true,
    streaming,
    awaitingRows: streaming && options.awaitingRows === true,
    serverQuery,
    updatable: options.updatable ?? null,
    resizable: options.resizable === true,
    collapsedInitialWidth: options.collapsedInitialWidth ?? null,
    cancellable: options.cancellable === true,
    loadingText: options.loadingText ?? null,
    info: options.info ?? ``,
  };
}

const liveTables = new Map<string, { options: DataTableOptions<any>; handlers: DataTableHandlers<any>; post: (message: any) => void }>();
let nextTableId = 0;

/** Makes a table's rows reachable from its right-click commands; render it with the returned id */
export function registerDataTable<T>(options: DataTableOptions<T>, handlers: DataTableHandlers<T>, post: (message: any) => void): vscode.Disposable & { id: string } {
  const id = `dt${++nextTableId}`;
  liveTables.set(id, { options, handlers, post });
  return { id, dispose: () => liveTables.delete(id) };
}

function rowActionContext<T>(post: (message: any) => void, options: DataTableOptions<T>, row: T): DataTableRowActionContext {
  return {
    removeRow: () => {
      const index = options.rows.indexOf(row);
      if (index < 0) return;

      if (options.streaming) {
        options.rows.splice(index, 1);
        post({ command: `removeRow`, row: index });
      } else {
        updateDataTableRows(post, options, options.rows.filter(candidate => candidate !== row));
      }
    },
  };
}

export async function runDataTableRowAction(actionId: string, context: any): Promise<void> {
  const table = liveTables.get(context?.dtTable);
  const row = table?.options.rows[context?.dtRow];
  if (table && row !== undefined) {
    await table.handlers.onAction?.(actionId, row, rowActionContext(table.post, table.options, row));
  }
}

/**
 * Render a complete HTML page for the data table. Assign it to a webview's
 * `.html`, then route its messages through {@link handleDataTableMessage}. Pass the id of
 * a {@link registerDataTable} registration when the table has row actions.
 */
export function renderDataTable<T>(options: DataTableOptions<T>, tableId = ``): string {
  const model = toWire(options, tableId);
  const subtitleFn = typeof options.subtitle === `function` ? options.subtitle : undefined;
  const initialSubtitle = subtitleFn
    ? subtitleFn(model.rows.length, model.rows.length)
    : (model.subtitleTemplate ?? ``);
  const showToolbar = Boolean(model.title || model.search);
  const searchIcon = /*html*/ `<span slot="content-before" class="dt-search-icon">
          <!-- codicon "search" -->
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <path d="M10.02 10.727a5.5 5.5 0 1 1 .707-.707l3.127 3.126a.5.5 0 0 1-.708.708l-3.127-3.127ZM11 6.5a4.5 4.5 0 1 0-9 0 4.5 4.5 0 0 0 9 0Z"/>
          </svg>
        </span>`;
  // Server-side search needs the columns of the first page
  const searchDisabled = model.serverQuery && model.columns.length === 0;

  return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <script defer type="module">${webComponents}</script>
  <style>
    /* Palette aligned with Core's FastTable (frontendTables.generateFastTable) */
    :root {
      --dt-fg-rgb: var(--vscode-editor-foreground-rgb, 204, 204, 204);
      --dt-accent: var(--vscode-focusBorder);
      --dt-surface: rgba(var(--dt-fg-rgb), 0.03);
      --dt-border: rgba(var(--dt-fg-rgb), 0.08);
      --dt-header-a: rgba(var(--dt-fg-rgb), 0.08);
      --dt-header-b: rgba(var(--dt-fg-rgb), 0.05);
      --dt-zebra-odd: rgba(var(--dt-fg-rgb), 0.06);
      --dt-zebra-even: rgba(var(--dt-fg-rgb), 0.20);
      --dt-muted: var(--vscode-descriptionForeground);
      /* Yellow is too washed-out on a light theme; overridden below via VS Code's body class */
      --dt-null-color: var(--vscode-charts-yellow);
    }
    body.vscode-light, body.vscode-high-contrast-light {
      --dt-null-color: var(--vscode-charts-red);
    }

    html, body { height: 100%; }
    body {
      margin: 0;
      padding: 0;               /* override the webview's injected body padding */
      display: flex;
      flex-direction: column;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-foreground);
      background-color: var(--vscode-editor-background);
    }

    /* --- top bar: title + search --- */
    #toolbar {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 4px 14px;
      background-color: var(--dt-surface);
      border-bottom: 1px solid var(--dt-border);
    }
    #title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #dtEditBadge {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 1px 8px;
      border-radius: 10px;
      font-size: 0.9em;
      white-space: nowrap;
      color: var(--vscode-badge-foreground);
      background-color: var(--vscode-badge-background);
      cursor: default;
    }
    #dtEditBadge svg { display: block; }
    #search { width: min(280px, 45vw); }
    #toolbarEnd { margin-left: auto; display: flex; align-items: center; gap: 6px; }
    .dt-search-icon { display: flex; align-items: center; color: var(--dt-muted); }
    .dt-search-clear { display: flex; align-items: center; cursor: pointer; border-radius: 3px; color: var(--vscode-icon-foreground, var(--vscode-foreground)); }
    .dt-search-clear:hover { background-color: var(--vscode-toolbar-hoverBackground); }
    .dt-search-clear[hidden] { display: none; }
    #dtModified {
      display: flex;
      align-items: center;
      padding: 2px;
      border-radius: 3px;
      color: var(--vscode-editorInfo-foreground, var(--dt-accent));
      cursor: pointer;
    }
    #dtModified:hover, #dtModified.pinned { background-color: var(--vscode-toolbar-hoverBackground); }
    #dtModified:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
    #dtModified[hidden] { display: none; }
    #dtModifiedPopup {
      position: fixed;
      z-index: 10;
      max-width: min(640px, calc(100vw - 16px));
      padding: 4px 8px;
      border-radius: 3px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-editorHoverWidget-foreground, var(--vscode-foreground));
      background-color: var(--vscode-editorHoverWidget-background, var(--vscode-editor-background));
      border: 1px solid var(--vscode-editorHoverWidget-border, var(--dt-border));
      box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.36));
    }
    #dtModifiedPopup[hidden] { display: none; }
    #dtHeaderHover {
      position: fixed;
      z-index: 10;
      display: grid;
      grid-template-columns: auto auto;
      gap: 2px 12px;
      margin: 0;
      max-width: min(480px, calc(100vw - 16px));
      padding: 4px 8px;
      border-radius: 3px;
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-editorHoverWidget-foreground, var(--vscode-foreground));
      background-color: var(--vscode-editorHoverWidget-background, var(--vscode-editor-background));
      border: 1px solid var(--vscode-editorHoverWidget-border, var(--dt-border));
      box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0, 0, 0, 0.36));
      pointer-events: none;
    }
    #dtHeaderHover[hidden] { display: none; }
    #dtHeaderHover dt { font-weight: 600; }
    #dtHeaderHover dd { margin: 0; overflow-wrap: anywhere; }
    #openInEditor { flex: 0 0 auto; }
    #openInEditor svg { display: block; }

    /* --- the scrollable grid --- */
    #gridScroll {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      font-size: 0.9em;
      position: relative;
    }
    #grid {
      display: grid;
      width: max-content;
      min-width: 100%;
      align-content: start;
    }
    .dt-row { display: contents; }

    .dt-h, .dt-c {
      padding: 5px 15px;
      border-bottom: 1px solid var(--dt-border);
    }

    .dt-h {
      position: sticky;
      top: 0;
      z-index: 1;
      background:
        linear-gradient(180deg, var(--dt-header-a) 0%, var(--dt-header-b) 100%),
        var(--vscode-editor-background);
      border-bottom: 2px solid var(--dt-accent);
      border-right: 1px solid var(--dt-border);   /* column separator */
      color: var(--vscode-foreground);
      font-weight: 700;
      font-size: 0.95em;
      letter-spacing: 0.5px;
      text-transform: uppercase;
      white-space: pre-line;   /* lets a two-line "name / label" heading wrap on \\n */
      cursor: default;
      user-select: none;
    }
    .dt-h.sortable { cursor: pointer; }
    /* Dragging a header moves its column; the bar shows where it will land */
    .dt-h.dt-dragging { opacity: 0.5; }
    .dt-h.dt-drop-before { box-shadow: inset 3px 0 0 var(--dt-accent); }
    .dt-h.dt-drop-after { box-shadow: inset -3px 0 0 var(--dt-accent); }
    .dt-h .arrow { margin-left: 5px; opacity: 0.7; font-size: 0.85em; }
    .dt-h-label { display: inline; }

    /* Match the SQL results grid: monospace cell values */
    .dt-c {
      font-family: monospace;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-width: 520px;
    }
    .dt-c.right { text-align: right; }
    .dt-c.center { text-align: center; }
    .dt-row.odd > .dt-c { background-color: var(--dt-zebra-odd); }
    .dt-row.even > .dt-c { background-color: var(--dt-zebra-even); }
    .dt-row:hover > .dt-c { background-color: var(--vscode-list-hoverBackground); }

    /* Selected cells (click, drag, Shift+click, Ctrl+click, Ctrl+A), copied with Ctrl+C */
    #grid > .dt-row > .dt-c.dt-sel,
    #grid.dt-all-selected > .dt-row:not(.dt-draft) > .dt-c:not(.dt-filler) {
      background-color: var(--vscode-editor-selectionBackground);
      color: var(--vscode-editor-selectionForeground, inherit);
    }
    /* While a drag spans several cells it selects cells, not text */
    #grid.dt-selecting { user-select: none; }

    /* Pretty-printed JSON values keep their indentation, like the results grid */
    .dt-json { display: block; white-space: pre; }
    .dt-c:has(.dt-json) { max-width: none; }

    /* NULL values: italic bold, orange on dark themes / red on light themes (see --dt-null-color) */
    .dt-null {
      font-style: italic;
      font-weight: bold;
      color: var(--dt-null-color);
    }

    /* Keeps an empty value tall enough to show the caret and the edit outline */
    .dt-hoverable { min-height: 1lh; }
    .dt-hoverable[contenteditable="true"] {
      outline: 1px solid var(--dt-accent);
      outline-offset: -1px;
    }

    /* New row of an updatable table, until its INSERT runs */
    .dt-row.dt-draft > .dt-c { background-color: var(--vscode-diffEditor-insertedLineBackground, rgba(155, 185, 85, 0.2)); }
    .dt-row.dt-draft.dt-pending > .dt-c { opacity: 0.6; }
    .dt-draft-value { min-height: 1lh; }
    .dt-draft-value[contenteditable="true"] {
      outline: 1px solid var(--dt-border);
      outline-offset: -1px;
    }
    .dt-draft-value[contenteditable="true"]:focus { outline-color: var(--dt-accent); }
    .dt-draft-value:empty::before {
      content: attr(data-placeholder);
      font-style: italic;
      color: var(--dt-muted);
    }
    .dt-draft-value.dt-null:empty::before { color: var(--dt-null-color); font-weight: bold; }
    .dt-draft-fixed { font-style: italic; color: var(--dt-muted); }

    /* Statement an edit or a new row will run, above the grid so it can wrap. Always shown, so the grid doesn't move under the pointer. */
    #dtUpdateMessage {
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      gap: 2px;
      max-height: 30vh;
      overflow-y: auto;
      padding: 4px 14px;
      background-color: var(--dt-surface);
      border-bottom: 1px solid var(--dt-border);
    }
    #dtUpdateMessage pre {
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      font-family: var(--vscode-editor-font-family, monospace);
    }
    #dtUpdateMessage .dt-hint { color: var(--dt-muted); }
    #dtUpdateMessage .dt-error { color: var(--vscode-errorForeground); }

    .dt-grip {
      position: absolute;
      top: 0; right: 0; bottom: 0;
      width: 6px;
      cursor: col-resize;
      border-right: 1px solid var(--dt-border);
    }

    /* Soaks up leftover width so the header band and row hover reach the right edge */
    .dt-filler { padding: 0; max-width: none; border-right: none; }

    /* Search matches, colored like the editor's find matches */
    mark.dt-match {
      background-color: var(--vscode-editor-findMatchHighlightBackground);
      outline: 1px solid var(--vscode-editor-findMatchHighlightBorder, transparent);
      color: inherit;
    }

    #empty, #dtMessage { display: none; padding: 22px 16px; color: var(--dt-muted); text-align: center; }

    /* --- bottom bar: count + pagination / streaming status --- */
    #footer {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 3px 14px;
      background-color: var(--dt-surface);
      border-top: 1px solid var(--dt-border);
    }
    #subtitle, #dtStatus, #dtJobId { color: var(--dt-muted); }
    #footer .spacer { flex: 1 1 auto; }
    #pager { display: flex; align-items: center; gap: 4px; }
    #pager[hidden] { display: none; }
    #rangeInfo { color: var(--dt-muted); }

    /* --- initial loading overlay (streaming, or a static table opened while still loading) --- */
    #dtLoading {
      position: absolute;
      inset: 0;
      display: none;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 14px;
      background-color: var(--vscode-editor-background);
    }
    /* https://cssloaders.github.io */
    .dt-loader {
      width: 32px;
      height: 90px;
      position: relative;
      border-radius: 50% 50% 0 0;
      border-bottom: 10px solid #0055ff;
      background-color: #d6dce3;
      background-image: radial-gradient(ellipse at center, #d6dce3 34%, #0055ff 35%, #0055ff 54%, #d6dce3 55%), linear-gradient(#0055ff 10px, transparent 0);
      background-size: 28px 28px;
      background-position: center 20px , center 2px;
      background-repeat: no-repeat;
      box-sizing: border-box;
      animation: dtLoaderBack 1s linear infinite alternate;
    }
    .dt-loader::before {
      content: '';
      box-sizing: border-box;
      position: absolute;
      left: 50%;
      transform: translateX(-50%);
      width: 64px;
      height: 44px;
      border-radius: 50%;
      box-shadow: 0px 15px #0055ff inset;
      top: 67px;
    }
    .dt-loader::after {
      content: '';
      position: absolute;
      left: 50%;
      transform: translateX(-50%) rotate(45deg);
      width: 34px;
      height: 34px;
      top: 112%;
      background: radial-gradient(ellipse at center, #ffdf00 8%, rgba(249, 62, 0, 0.6) 24%, rgba(0, 0, 0, 0) 100%);
      border-radius: 50% 50% 0;
      background-repeat: no-repeat;
      background-position: -44px -44px;
      background-size: 100px 100px;
      box-shadow: 4px 4px 12px 0px rgba(255, 61, 0, 0.5);
      box-sizing: border-box;
      animation: dtLoaderFront 1s linear infinite alternate;
    }
    @keyframes dtLoaderBack {
      0%, 30%, 70% { transform: translateY(0px); }
      20%, 40%, 100% { transform: translateY(-5px); }
    }
    @keyframes dtLoaderFront {
      0% {
        box-shadow: 4px 4px 12px 2px rgba(255, 61, 0, 0.75);
        width: 34px; height: 34px;
        background-position: -44px -44px;
        background-size: 100px 100px;
      }
      100% {
        box-shadow: 2px 2px 8px 0px rgba(255, 61, 0, 0.5);
        width: 30px; height: 28px;
        background-position: -36px -36px;
        background-size: 80px 80px;
      }
    }
  </style>
</head>
<body style="padding: 0;">
  <div id="toolbar" ${showToolbar ? `` : `style="display:none"`}>
    <span id="title" title="${escapeHtml(model.title)}">${escapeHtml(model.title)}</span>
    ${model.updatable ? /*html*/ `<span id="dtEditBadge" title="Changes are written to ${escapeHtml(model.updatable.table)}: click a cell to change it, right-click a row to delete it, use Add Row to insert one">
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true">
        <path d="M11 2.5 13.5 5 6 12.5H3.5V10z"/>
        <path d="M9.5 4 12 6.5"/>
      </svg>
      Editing ${escapeHtml(model.updatable.table)}
    </span>` : ``}
    <span id="toolbarEnd">
      <span id="dtModified" role="button" tabindex="0" aria-label="Query details" aria-controls="dtModifiedPopup" aria-expanded="false" hidden>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
          <circle cx="8" cy="8" r="6.4"/>
          <path d="M8 7.2v4.3" stroke-linecap="round"/>
          <circle cx="8" cy="4.9" r="0.8" fill="currentColor" stroke="none"/>
        </svg>
      </span>
      <div id="dtModifiedPopup" role="tooltip" hidden></div>
      ${model.search ? /*html*/ `<vscode-textfield id="search" type="text" placeholder="${escapeHtml(model.searchPlaceholder)}" value="${escapeHtml(model.initialQuery)}"${searchDisabled ? ` disabled` : ``}>
        ${searchIcon}
        <span slot="content-after" id="searchClear" class="dt-search-clear" title="Clear"${model.initialQuery ? `` : ` hidden`}>
          <!-- codicon "close" -->
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <path d="m8.707 8 3.646-3.646a.5.5 0 0 0-.707-.707L8 7.293 4.354 3.647a.5.5 0 0 0-.707.707L7.293 8l-3.646 3.646a.5.5 0 0 0 .708.707l3.646-3.646 3.646 3.646a.498.498 0 0 0 .708 0 .5.5 0 0 0 0-.707L8.709 8h-.002Z"/>
          </svg>
        </span>
      </vscode-textfield>` : ``}
      ${model.canOpenInEditor ? /*html*/ `<vscode-button id="openInEditor" secondary title="Move this table into the editor">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12.5 9.5V13a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1H7"/>
          <path d="M10 2.5h3.5V6"/>
          <path d="M13.5 2.5 8 8"/>
        </svg>
      </vscode-button>` : ``}
    </span>
  </div>

  ${model.updatable ? /*html*/ `<div id="dtUpdateMessage" aria-live="polite"></div>` : ``}
  <dl id="dtHeaderHover" role="tooltip" hidden></dl>
  <div id="gridScroll">
    <div id="grid" data-vscode-context='{"dtCells": true, "preventDefaultContextMenuItems": true}'></div>
    <div id="empty">${escapeHtml(model.emptyMessage)}</div>
    <div id="dtMessage"></div>
    <div id="dtSentinel" style="height:1px;"></div>
    <div id="dtLoading">
      <span class="dt-loader"></span>
      <p id="dtLoadingText">${escapeHtml(model.loadingText ?? ``)}</p>
      ${model.cancellable ? /*html*/ `<vscode-button id="dtCancel">Cancel</vscode-button>` : ``}
    </div>
  </div>

  <div id="footer">
    ${model.streaming ? /*html*/ `
      <span id="dtStatus"></span>
      <span id="dtJobId"></span>
      <span class="spacer"></span>
    ` : /*html*/ `
      <span id="subtitle">${escapeHtml(initialSubtitle)}</span>
      <span class="spacer"></span>
      <span id="pager" hidden>
        <vscode-button id="firstPage" appearance="secondary" title="First page">«</vscode-button>
        <vscode-button id="prevPage" appearance="secondary" title="Previous page">‹</vscode-button>
        <span id="pageInfo"></span>
        <vscode-button id="nextPage" appearance="secondary" title="Next page">›</vscode-button>
        <vscode-button id="lastPage" appearance="secondary" title="Last page">»</vscode-button>
      </span>
      <span id="rangeInfo"></span>
    `}
  </div>

  <script defer>
    const vscode = acquireVsCodeApi();
    const MODEL = ${JSON.stringify(model)};

    const state = {
      query: MODEL.initialQuery,
      // serverQuery: the search the shown rows were fetched with
      appliedQuery: MODEL.initialQuery,
      page: 1,
      sortCol: MODEL.initialSort,
      sortDir: MODEL.initialDir,
      view: [],
      // awaitingRows: held until the first appendRows, so the sentinel can't restart the query
      isFetching: MODEL.awaitingRows,
      noMoreRows: false,
      isDone: false,
      allRows: false,
      myQueryId: undefined,
      zebraCount: 0,
      adjustingColumn: undefined,
      startOffset: 0,
    };
    let headerBuilt = false;
    let handleCellResponse = function (id, success) {};
    let handleInsertResponse = function (id, success) {};
    let discardDraftRow = function () {};
    let openDraftRow = function () {};
    let clearCellSelection = function () {};
    let paintCellSelection = function () {};

    const el = (id) => document.getElementById(id);
    const grid = el("grid");

    // Columns in the order shown (indexes into MODEL.columns), and each column's grid track by that index
    let columnOrder = [];
    let columnTracks = [];

    function resetColumnLayout() {
      const capped = MODEL.resizable && MODEL.collapsedInitialWidth;
      columnOrder = MODEL.columns.map((_, i) => i);
      columnTracks = MODEL.columns.map((c) => (capped ? MODEL.collapsedInitialWidth : c.track));
    }

    function applyGridTemplate() {
      grid.style.gridTemplateColumns = columnOrder.map((i) => columnTracks[i] || "max-content").join(" ") + " minmax(0, 1fr)";
    }

    /** Appends a row's cells (indexed by column) in the order the columns are shown */
    function appendInColumnOrder(rowEl, cells, before) {
      const order = columnOrder.length === cells.length ? columnOrder : cells.map((_, i) => i);
      order.forEach((c) => { if (cells[c]) rowEl.insertBefore(cells[c], before || null); });
    }

    function moveColumn(from, to, after) {
      const order = columnOrder.filter((c) => c !== from);
      const at = order.indexOf(to) + (after ? 1 : 0);
      order.splice(at, 0, from);
      if (order.every((c, i) => c === columnOrder[i])) return;
      columnOrder = order;
      applyGridTemplate();

      const headerFiller = grid.querySelector(":scope > .dt-h.dt-filler");
      const headers = [];
      grid.querySelectorAll(":scope > .dt-h:not(.dt-filler)").forEach((h) => { headers[Number(h.dataset.c)] = h; });
      appendInColumnOrder(grid, headers, headerFiller);

      grid.querySelectorAll(":scope > .dt-row").forEach((rowEl) => {
        const cells = [];
        Array.from(rowEl.children).forEach((cell) => { if (cell.dataset.c !== undefined) cells[Number(cell.dataset.c)] = cell; });
        appendInColumnOrder(rowEl, cells, rowEl.querySelector(":scope > .dt-filler"));
      });
      // A selected range spans the columns between its corners as they are now shown
      paintCellSelection();
    }

    function headerCellCount() {
      return MODEL.columns.length + 1;
    }

    // ----- header ----------------------------------------------------------
    let headerHoverTimer;

    function showHeaderHover(h, index) {
      const details = MODEL.columns[index]?.details;
      if (!details || !details.length || !h.isConnected) return;
      const hover = el("dtHeaderHover");
      hover.replaceChildren(...details.flatMap(([label, value]) => {
        const dt = document.createElement("dt");
        dt.textContent = label;
        const dd = document.createElement("dd");
        dd.textContent = value;
        return [dt, dd];
      }));
      hover.hidden = false;
      const rect = h.getBoundingClientRect();
      const margin = 8;
      const left = Math.min(rect.left, window.innerWidth - hover.offsetWidth - margin);
      hover.style.left = Math.max(margin, left) + "px";
      hover.style.top = (rect.bottom + 4) + "px";
    }

    function hideHeaderHover() {
      clearTimeout(headerHoverTimer);
      el("dtHeaderHover").hidden = true;
    }

    function attachHeaderHover(h, index) {
      h.addEventListener("mouseenter", () => {
        clearTimeout(headerHoverTimer);
        headerHoverTimer = setTimeout(() => showHeaderHover(h, index), 500);
      });
      h.addEventListener("mouseleave", hideHeaderHover);
      h.addEventListener("mousedown", hideHeaderHover);
    }

    el("gridScroll").addEventListener("scroll", hideHeaderHover, { passive: true });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideHeaderHover(); });

    function attachGrip(headerCell, index) {
      const grip = document.createElement("div");
      grip.className = "dt-grip";
      grip.addEventListener("mousedown", (e) => {
        e.stopPropagation();
        // Keeps the header from starting a column drag, so a drag on the grip only resizes
        e.preventDefault();
        state.adjustingColumn = index;
        state.startOffset = headerCell.offsetWidth - e.pageX;
      });
      grip.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        columnTracks[index] = "max-content";
        applyGridTemplate();
      });
      headerCell.appendChild(grip);
    }

    if (MODEL.resizable) {
      let endedResize = false;
      document.addEventListener("mousemove", (e) => {
        if (state.adjustingColumn === undefined) return;
        columnTracks[state.adjustingColumn] = Math.max(state.startOffset + e.pageX, 40) + "px";
        applyGridTemplate();
      });
      document.addEventListener("mouseup", () => {
        if (state.adjustingColumn === undefined) return;
        state.adjustingColumn = undefined;
        // The click that follows lands on whatever holds both the grip and the release point,
        // usually the header itself, and would toggle its sort.
        endedResize = true;
        setTimeout(() => { endedResize = false; });
      });
      document.addEventListener("click", (e) => {
        if (!endedResize) return;
        endedResize = false;
        e.stopPropagation();
        e.preventDefault();
      }, true);
    }

    // ----- drag a header onto another to move its column ----------------
    let draggedColumn;

    function clearDropMarks() {
      grid.querySelectorAll(":scope > .dt-drop-before, :scope > .dt-drop-after").forEach((h) => h.classList.remove("dt-drop-before", "dt-drop-after"));
    }

    function attachColumnDrag(h, index) {
      h.draggable = true;
      h.addEventListener("dragstart", (e) => {
        hideHeaderHover();
        draggedColumn = index;
        h.classList.add("dt-dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", MODEL.columns[index]?.title ?? "");
      });
      h.addEventListener("dragover", (e) => {
        if (draggedColumn === undefined) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const rect = h.getBoundingClientRect();
        const after = e.clientX > rect.left + rect.width / 2;
        if (!h.classList.contains(after ? "dt-drop-after" : "dt-drop-before")) {
          clearDropMarks();
          if (draggedColumn !== index) h.classList.add(after ? "dt-drop-after" : "dt-drop-before");
        }
      });
      h.addEventListener("dragleave", (e) => {
        if (!h.contains(e.relatedTarget)) h.classList.remove("dt-drop-before", "dt-drop-after");
      });
      h.addEventListener("drop", (e) => {
        if (draggedColumn === undefined) return;
        e.preventDefault();
        const after = h.classList.contains("dt-drop-after");
        const before = h.classList.contains("dt-drop-before");
        if (draggedColumn !== index && (after || before)) moveColumn(draggedColumn, index, after);
      });
      h.addEventListener("dragend", () => {
        draggedColumn = undefined;
        clearDropMarks();
        h.classList.remove("dt-dragging");
      });
    }

    function buildHeader() {
      hideHeaderHover();
      Array.from(grid.querySelectorAll(":scope > .dt-h")).forEach((n) => n.remove());
      resetColumnLayout();
      applyGridTemplate();
      const headers = MODEL.columns.map((col, index) => {
        const h = document.createElement("div");
        h.className = "dt-h" + (col.sortable ? " sortable" : "");
        h.dataset.c = String(index);
        if (col.tooltip) h.title = col.tooltip;
        const label = document.createElement("span");
        label.className = "dt-h-label";
        label.textContent = col.title;
        h.appendChild(label);
        if (col.sortable) h.addEventListener("click", () => toggleSort(index));
        attachHeaderHover(h, index);
        const arrow = document.createElement("span");
        arrow.className = "arrow";
        arrow.dataset.for = String(index);
        h.appendChild(arrow);
        if (MODEL.resizable) attachGrip(h, index);
        attachColumnDrag(h, index);
        return h;
      });
      appendInColumnOrder(grid, headers);
      const filler = document.createElement("div");
      filler.className = "dt-h dt-filler";
      grid.appendChild(filler);
      refreshArrows();
    }

    function updateHeaderTitles() {
      const headers = [];
      grid.querySelectorAll(":scope > .dt-h:not(.dt-filler)").forEach((h) => { headers[Number(h.dataset.c)] = h; });
      MODEL.columns.forEach((col, i) => {
        const h = headers[i];
        if (!h) return;
        const label = h.querySelector(".dt-h-label");
        if (label) label.textContent = col.title;
        if (col.tooltip) h.title = col.tooltip; else h.removeAttribute("title");
      });
    }

    function setColumns(newColumns) {
      MODEL.columns = newColumns;
      if (!headerBuilt) {
        buildHeader();
        headerBuilt = true;
      } else {
        updateHeaderTitles();
      }
    }

    function refreshArrows() {
      document.querySelectorAll("#grid .dt-h .arrow").forEach((a) => {
        const idx = Number(a.dataset.for);
        a.textContent = idx === state.sortCol ? (state.sortDir === "asc" ? "▲" : "▼") : "";
      });
    }

    function toggleSort(index) {
      if (MODEL.streaming && !MODEL.serverQuery) return;
      if (state.sortCol !== index) {
        state.sortCol = index;
        state.sortDir = "asc";
      } else if (state.sortDir === "asc") {
        state.sortDir = "desc";
      } else {
        state.sortCol = -1;
        state.sortDir = "asc";
      }
      state.page = 1;
      refreshArrows();
      if (MODEL.streaming) {
        const sorted = state.sortCol >= 0;
        vscode.postMessage({ command: "sortChange", columnId: sorted ? MODEL.columns[index].id : undefined, direction: state.sortDir });
      } else {
        render();
      }
    }

    // ----- filter / sort / paginate (static tables) ------------------------
    function compare(a, b) {
      const col = state.sortCol;
      if (col < 0) return 0;
      const ka = a.k[col];
      const kb = b.k[col];
      if (typeof ka === "number" && typeof kb === "number") return ka - kb;
      const sa = String(ka), sb = String(kb);
      const na = Number(sa), nb = Number(sb);
      if (sa.trim() !== "" && sb.trim() !== "" && !Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
      return sa.localeCompare(sb, undefined, { numeric: true, sensitivity: "base" });
    }

    function computeView() {
      const terms = state.query.toLowerCase().split(/\\s+/).filter(Boolean);
      let rows = MODEL.rows.filter((r) => terms.every((t) => r.s.includes(t)));
      if (state.sortCol >= 0) {
        rows = rows.slice().sort((a, b) => {
          const c = compare(a, b);
          return state.sortDir === "asc" ? c : -c;
        });
      }
      state.view = rows;
    }

    function pageCount() {
      if (!MODEL.pageSize) return 1;
      return Math.max(1, Math.ceil(state.view.length / MODEL.pageSize));
    }

    function currentPageRows() {
      if (!MODEL.pageSize) return state.view;
      const start = (state.page - 1) * MODEL.pageSize;
      return state.view.slice(start, start + MODEL.pageSize);
    }

    // ----- search match highlighting ---------------------------------------
    function highlightTerms() {
      const text = (MODEL.serverQuery ? state.appliedQuery : state.query).trim().toLowerCase();
      if (!text) return [];
      return MODEL.serverQuery ? [text] : text.split(/\\s+/).filter(Boolean);
    }

    function highlightIn(root, terms) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const textNodes = [];
      while (walker.nextNode()) textNodes.push(walker.currentNode);

      textNodes.forEach((node) => {
        const text = node.nodeValue;
        const lower = text.toLowerCase();
        const ranges = [];
        terms.forEach((term) => {
          let at = lower.indexOf(term);
          while (at !== -1) {
            ranges.push([at, at + term.length]);
            at = lower.indexOf(term, at + term.length);
          }
        });
        if (!ranges.length) return;

        // Merge overlapping terms into single marks
        ranges.sort((a, b) => a[0] - b[0]);
        const merged = [];
        ranges.forEach((r) => {
          const last = merged[merged.length - 1];
          if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
          else merged.push(r.slice());
        });

        const frag = document.createDocumentFragment();
        let pos = 0;
        merged.forEach(([start, end]) => {
          if (start > pos) frag.appendChild(document.createTextNode(text.slice(pos, start)));
          const mark = document.createElement("mark");
          mark.className = "dt-match";
          mark.textContent = text.slice(start, end);
          frag.appendChild(mark);
          pos = end;
        });
        if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
        node.parentNode.replaceChild(frag, node);
      });
    }

    // ----- row DOM construction (shared: static render + streaming append) -
    function buildRowElement(wireRow, zebraIndex, terms) {
      const rowEl = document.createElement("div");
      rowEl.className = "dt-row " + (zebraIndex % 2 ? "even" : "odd");
      rowEl.dataset.i = String(wireRow.i);
      if (wireRow.a.length) {
        // Read by VS Code's webview/context menu
        const context = { webviewSection: "dtRow", dtTable: MODEL.tableId, dtRow: wireRow.i, preventDefaultContextMenuItems: true };
        wireRow.a.forEach((id) => { context["dtAction_" + id] = true; });
        rowEl.dataset.vscodeContext = JSON.stringify(context);
      }
      if (wireRow.p) rowEl.dataset.primary = wireRow.p;
      const cells = wireRow.c.map((cellHtml, c) => {
        const col = MODEL.columns[c];
        const cell = document.createElement("div");
        cell.className = "dt-c" + (col && col.align !== "left" ? " " + col.align : "");
        cell.dataset.c = String(c);
        if (MODEL.updatable && col) cell.dataset.col = col.id;
        cell.innerHTML = cellHtml;
        if (terms.length) highlightIn(cell, terms);
        return cell;
      });
      appendInColumnOrder(rowEl, cells);
      const filler = document.createElement("div");
      filler.className = "dt-c dt-filler";
      rowEl.appendChild(filler);
      return rowEl;
    }

    // ----- rendering (static tables: full rebuild per search/sort/page) ---
    function render() {
      clearCellSelection();
      computeView();
      if (state.page > pageCount()) state.page = pageCount();

      // Drop existing rows, keep the header cells
      const headerCount = headerCellCount();
      while (grid.children.length > headerCount) grid.removeChild(grid.lastChild);

      const terms = highlightTerms();
      const frag = document.createDocumentFragment();
      currentPageRows().forEach((r, rowIndex) => frag.appendChild(buildRowElement(r, rowIndex, terms)));
      grid.appendChild(frag);

      const empty = el("empty");
      empty.textContent = MODEL.rows.length === 0 && MODEL.noRowsMessage ? MODEL.noRowsMessage : MODEL.emptyMessage;
      // "" would fall back to the stylesheet's display: none
      empty.style.display = state.view.length ? "none" : "block";
      grid.style.display = state.view.length ? "grid" : "none";

      updateSubtitle();
      updatePager();
      setModification(localModificationText());
    }

    // ----- sort/filter indicator ---------------------------------------------
    const modifiedIcon = el("dtModified");
    const modifiedPopup = el("dtModifiedPopup");
    let modifiedPinned = false;

    function setModification(text) {
      const shown = [text, MODEL.info].filter(Boolean).join("\\n\\n");
      modifiedIcon.hidden = !shown;
      modifiedPopup.textContent = shown;
      if (!shown) hideModificationPopup();
      else if (!modifiedPopup.hidden) placeModificationPopup();
    }

    function placeModificationPopup() {
      const icon = modifiedIcon.getBoundingClientRect();
      const margin = 8;
      const left = Math.min(icon.left, window.innerWidth - modifiedPopup.offsetWidth - margin);
      modifiedPopup.style.left = Math.max(margin, left) + "px";
      modifiedPopup.style.top = (icon.bottom + 4) + "px";
    }

    function showModificationPopup() {
      if (modifiedIcon.hidden || !modifiedPopup.textContent) return;
      modifiedPopup.hidden = false;
      modifiedIcon.setAttribute("aria-expanded", "true");
      placeModificationPopup();
    }

    function hideModificationPopup() {
      modifiedPinned = false;
      modifiedIcon.classList.remove("pinned");
      modifiedPopup.hidden = true;
      modifiedIcon.setAttribute("aria-expanded", "false");
    }

    function toggleModificationPin() {
      if (modifiedPinned) {
        hideModificationPopup();
      } else {
        modifiedPinned = true;
        modifiedIcon.classList.add("pinned");
        showModificationPopup();
      }
    }

    modifiedIcon.addEventListener("mouseenter", showModificationPopup);
    modifiedIcon.addEventListener("mouseleave", () => { if (!modifiedPinned) hideModificationPopup(); });
    modifiedIcon.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleModificationPin();
    });
    modifiedIcon.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleModificationPin();
      }
    });
    document.addEventListener("click", (e) => {
      if (modifiedPinned && !modifiedPopup.contains(e.target)) hideModificationPopup();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !modifiedPopup.hidden) hideModificationPopup();
    });
    window.addEventListener("resize", () => { if (!modifiedPopup.hidden) placeModificationPopup(); });
    setModification("");

    function localModificationText() {
      const lines = [];
      const query = state.query.trim();
      if (query) lines.push('Filtered: rows with "' + query + '" in any column');
      if (state.sortCol >= 0 && MODEL.columns[state.sortCol]) {
        lines.push("Sorted: by " + MODEL.columns[state.sortCol].title + (state.sortDir === "desc" ? " descending" : " ascending"));
      }
      return lines.join("\\n");
    }

    function updateSubtitle() {
      if (MODEL.hasSubtitleFn) {
        vscode.postMessage({ command: "subtitle", shown: state.view.length, total: MODEL.rows.length });
      } else if (MODEL.subtitleTemplate === null) {
        el("subtitle").textContent = state.view.length + " of " + MODEL.rows.length;
      }
    }

    function updatePager() {
      const pager = el("pager");
      if (!MODEL.pageSize || state.view.length <= MODEL.pageSize) {
        pager.hidden = true;
        el("rangeInfo").textContent = "";
        return;
      }
      pager.hidden = false;
      const pages = pageCount();
      el("pageInfo").textContent = " " + state.page + " / " + pages + " ";
      const start = (state.page - 1) * MODEL.pageSize + 1;
      const end = Math.min(state.view.length, state.page * MODEL.pageSize);
      el("rangeInfo").textContent = start + "–" + end;
      el("firstPage").disabled = state.page <= 1;
      el("prevPage").disabled = state.page <= 1;
      el("nextPage").disabled = state.page >= pages;
      el("lastPage").disabled = state.page >= pages;
    }

    function goto(page) {
      state.page = Math.min(Math.max(1, page), pageCount());
      render();
    }
    if (el("firstPage")) {
      el("firstPage").addEventListener("click", () => goto(1));
      el("prevPage").addEventListener("click", () => goto(state.page - 1));
      el("nextPage").addEventListener("click", () => goto(state.page + 1));
      el("lastPage").addEventListener("click", () => goto(pageCount()));
    }

    // ----- streaming: append-only fast path (never touches existing rows) -
    function hideLoading() {
      el("dtLoading").style.display = "none";
    }

    // Drops rows on screen and shows the loading overlay again, keeping the built header.
    function resetStreamingRows() {
      discardDraftRow();
      clearCellSelection();
      const headerCount = headerCellCount();
      while (grid.children.length > headerCount) grid.removeChild(grid.lastChild);
      MODEL.rows = [];
      state.zebraCount = 0;
      state.isDone = false;
      state.noMoreRows = false;
      state.isFetching = false;
      el("dtMessage").style.display = "none";
      el("dtSentinel").style.display = "";
      grid.style.display = "grid";
      if (MODEL.loadingText) el("dtLoading").style.display = "flex";
    }

    function showStreamingMessage(text, keepHeader) {
      grid.style.display = keepHeader ? "grid" : "none";
      el("dtSentinel").style.display = "none";
      const msg = el("dtMessage");
      msg.textContent = text;
      msg.style.display = "block";
    }

    function hideStreamingMessage() {
      el("dtMessage").style.display = "none";
      grid.style.display = "grid";
    }

    function updateStreamingStatus(data) {
      const updatableSuffix = MODEL.updatable ? " Updatable." : "";
      const doneSuffix = state.isDone ? " End of data." : " More available.";
      const timed = typeof data.executionTimeMs === "number";
      const statusEl = el("dtStatus");
      if (data.isCL === true || MODEL.columns.length === 0) {
        statusEl.textContent = timed ? "Executed in " + Math.round(data.executionTimeMs) + "ms." : "Executed.";
      } else if (timed) {
        statusEl.textContent = "Loaded " + MODEL.rows.length + " rows in " + Math.round(data.executionTimeMs) + "ms." + doneSuffix + updatableSuffix;
      } else {
        statusEl.textContent = "Loaded " + MODEL.rows.length + " rows." + doneSuffix + updatableSuffix;
      }
      if (data.jobId) el("dtJobId").textContent = data.jobId;
    }

    function appendRowsToDom(wireRows) {
      const terms = highlightTerms();
      const frag = document.createDocumentFragment();
      wireRows.forEach((r) => {
        frag.appendChild(buildRowElement(r, state.zebraCount, terms));
        state.zebraCount++;
      });
      grid.appendChild(frag);
      MODEL.rows.push(...wireRows);
    }

    function emptyStreamingText() {
      return state.appliedQuery.trim() ? MODEL.emptyMessage : (MODEL.noRowsMessage || "No rows returned.");
    }

    // Rows are append-only, so a row's index is also its position on screen (a new row being typed is not one of them)
    function removeStreamingRow(index) {
      const rowEls = grid.querySelectorAll(":scope > .dt-row:not(.dt-draft)");
      if (!rowEls[index]) return;
      // The rows after it are renumbered
      clearCellSelection();
      rowEls[index].remove();
      MODEL.rows.splice(index, 1);
      state.zebraCount = MODEL.rows.length;

      for (let i = index; i < MODEL.rows.length; i++) {
        const rowEl = rowEls[i + 1];
        MODEL.rows[i].i = i;
        rowEl.dataset.i = String(i);
        rowEl.className = "dt-row " + (i % 2 ? "even" : "odd");
        if (rowEl.dataset.vscodeContext) {
          const context = JSON.parse(rowEl.dataset.vscodeContext);
          context.dtRow = i;
          rowEl.dataset.vscodeContext = JSON.stringify(context);
        }
      }

      updateStreamingStatus({});
      if (MODEL.rows.length) fetchIfSentinelVisible();
      else if (state.noMoreRows) showStreamingMessage(emptyStreamingText(), true);
      else if (!state.isFetching) requestFetch(state.allRows);
    }

    function requestFetch(allRows) {
      state.isFetching = true;
      if (MODEL.rows.length) el("dtStatus").textContent = "Loaded " + MODEL.rows.length + " rows. Fetching more…";
      vscode.postMessage({ command: "fetchRows", allRows: !!allRows, queryId: state.myQueryId });
    }

    // The observer won't fire again if a short page leaves the sentinel in view
    function fetchIfSentinelVisible() {
      if (state.isFetching || state.noMoreRows || !MODEL.rows.length) return;
      const sentinel = el("dtSentinel").getBoundingClientRect();
      if (sentinel.top <= el("gridScroll").getBoundingClientRect().bottom) requestFetch(state.allRows);
    }

    if (MODEL.streaming) {
      new IntersectionObserver((entries) => {
        if (entries[0].isIntersecting && !state.isFetching && !state.noMoreRows) {
          requestFetch(state.allRows);
        }
      }, { threshold: [0] }).observe(el("dtSentinel"));

      const cancelButton = el("dtCancel");
      if (cancelButton) {
        cancelButton.addEventListener("click", () => vscode.postMessage({ command: "cancel" }));
      }
    }

    // ----- search (static tables: local filter; serverQuery: re-run the query) -------
    let searchTimer;

    // Re-runs the query only when the trimmed text actually changed
    function applyServerSearch() {
      clearTimeout(searchTimer);
      if (state.query.trim() === state.appliedQuery.trim()) return;
      state.appliedQuery = state.query;
      vscode.postMessage({ command: "searchChange", query: state.query });
    }

    function applyLocalSearch() {
      clearTimeout(searchTimer);
      state.page = 1;
      render();
    }

    if (el("search")) {
      el("search").addEventListener("input", (ev) => {
        clearTimeout(searchTimer);
        state.query = ev.target.value || "";
        el("searchClear").hidden = !state.query;

        if (MODEL.streaming) {
          if (!MODEL.serverQuery) return;
          // Server round trip costs more than a local filter, so wait for a longer pause in typing
          searchTimer = setTimeout(applyServerSearch, 500);
          return;
        }

        searchTimer = setTimeout(applyLocalSearch, 150);
      });

      el("search").addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && MODEL.serverQuery) applyServerSearch();
      });

      el("searchClear").addEventListener("click", () => {
        el("search").value = "";
        state.query = "";
        el("searchClear").hidden = true;
        if (MODEL.serverQuery) applyServerSearch();
        else if (!MODEL.streaming) applyLocalSearch();
      });
    }

    // ----- move to the editor -------------------------------------
    function postOpenInEditor() {
      vscode.postMessage({
        command: "openInEditor",
        query: state.query,
        sortCol: state.sortCol,
        sortDir: state.sortDir,
      });
    }
    const openInEditor = el("openInEditor");
    if (openInEditor) openInEditor.addEventListener("click", postOpenInEditor);

    // ----- editable cells (updatable tables) --------------------------------
    (function setupEditableCells() {
      if (!MODEL.updatable) return;
      const updateTable = MODEL.updatable;
      const updateRequests = {};
      let cellCounter = 0;
      const validKeyPresses = ["Enter", "Backspace", "Delete", "ArrowLeft", "ArrowRight"];

      function isNumeric(str) {
        if (typeof str !== "string") return false;
        return !isNaN(str) && !isNaN(parseFloat(str));
      }

      // Statement (or error) on top, keys below
      function showSqlPreview(text, hintText, isError) {
        const box = el("dtUpdateMessage");
        if (!box) return;
        const statement = document.createElement("pre");
        statement.textContent = text;
        if (isError) statement.className = "dt-error";
        const hint = document.createElement("span");
        hint.className = "dt-hint";
        hint.textContent = hintText;
        box.replaceChildren(statement, hint);
      }

      function showIdleHint() {
        const box = el("dtUpdateMessage");
        if (!box) return;
        const hint = document.createElement("span");
        hint.className = "dt-hint";
        hint.textContent = "Click a cell to change it, right-click a row to delete it, or use Add Row in the toolbar to insert one.";
        box.replaceChildren(hint);
      }

      function restorePreview() {
        if (draft) showDraftPreview();
        else showIdleHint();
      }

      function restoreCell(cellNode, originalValue, wasNull) {
        cellNode.innerText = originalValue;
        cellNode.classList.toggle("dt-null", wasNull);
      }

      function requestCellUpdate(cellNode, originalValue, wasNull, statement, bindings, cell) {
        const id = ++cellCounter;
        updateRequests[id] = { cellNode, originalValue, wasNull };
        vscode.postMessage({ command: "update", id, update: statement, bindings, cell });
      }

      handleCellResponse = function (id, success) {
        const req = updateRequests[id];
        if (req) {
          if (!success) restoreCell(req.cellNode, req.originalValue, req.wasNull);
          delete updateRequests[id];
        }
      };

      grid.addEventListener("click", (e) => {
        // Shift+click and Ctrl+click select cells instead
        if (e.shiftKey || e.ctrlKey || e.metaKey) return;
        // Resolve from the cell: an empty value leaves nothing of .dt-hoverable to click on
        const cellDiv = e.target.closest(".dt-c");
        if (!cellDiv) return;
        const hoverable = cellDiv.querySelector(".dt-hoverable");
        if (!hoverable) return;
        const chosenColumn = cellDiv.dataset.col;
        if (!chosenColumn || chosenColumn === "RRN") return;
        const chosenColumnDetail = updateTable.columns.find((c) => c.name === chosenColumn);
        if (!chosenColumnDetail) return;
        if (hoverable.contentEditable === "true") return; // already editing

        const rowEl = cellDiv.parentElement;
        const updateKeyColumns = updateTable.columns.filter((c) => c.useInWhere);
        if (updateKeyColumns.length === 0) return;

        // Keyed by column name: the row's cell order need not match updateKeyColumns' order. null = SQL NULL.
        const idValues = {};
        Array.from(rowEl.children).forEach((cell) => {
          if (updateKeyColumns.some((c) => c.name === cell.dataset.col)) {
            const h = cell.querySelector(".dt-hoverable");
            idValues[cell.dataset.col] = h && h.classList.contains("dt-null") ? null : (h ? h.innerText : "");
          }
        });

        // Without every key column the WHERE could match other rows too
        const missingKeys = updateKeyColumns.filter((c) => !(c.name in idValues)).map((c) => c.name);
        if (missingKeys.length) {
          showSqlPreview("Add " + missingKeys.join(", ") + " to the select to change rows of " + updateTable.table + ".", "These columns identify the row.", true);
          return;
        }

        const originalValue = hoverable.innerText;
        const editableNode = hoverable;
        const wasNull = editableNode.classList.contains("dt-null");

        const getSqlStatement = (newValue, withSane, nullify) => {
          const useRrn = updateKeyColumns.length === 1 && updateKeyColumns.some((c) => c.name === "RRN");
          let bindings = [];
          let updateStatement = "UPDATE " + updateTable.table + " t SET t." + chosenColumn + " = ";

          if (nullify) {
            updateStatement += "NULL";
          } else {
            switch (chosenColumnDetail.jsType) {
              case "number":
                if (isNumeric(newValue)) {
                  bindings.push(newValue);
                  updateStatement += "?";
                } else {
                  return undefined;
                }
                break;
              case "asString":
                updateStatement += "?";
                bindings.push(newValue);
                break;
            }
          }

          const conditions = [];
          updateKeyColumns.forEach((keyColumn) => {
            const value = idValues[keyColumn.name];
            const target = useRrn && keyColumn.name === "RRN" ? "RRN(t)" : keyColumn.name;
            if (value === null) {
              conditions.push(target + " IS NULL");
              return;
            }
            conditions.push(target + " = ?");
            switch (keyColumn.jsType) {
              case "number": bindings.push(Number(value)); break;
              case "asString": bindings.push(value); break;
            }
          });
          // Never send an UPDATE that would hit every row
          if (conditions.length === 0) return undefined;
          updateStatement += " WHERE " + conditions.join(" AND ");

          let statementParts = updateStatement.split("?");
          let saneStatement = "";
          if (withSane) {
            for (let i = 0; i < statementParts.length; i++) {
              saneStatement += statementParts[i];
              if (bindings[i] !== undefined) {
                saneStatement += typeof bindings[i] === "string" ? "'" + bindings[i] + "'" : bindings[i];
              }
            }
          }

          return { updateStatement, bindings, saneStatement };
        };

        const updateHint = "Enter to save" + (chosenColumnDetail.isNullable ? ", Shift+Enter for null" : "") + ", Escape to cancel";
        const updateMessageWithSql = (newValue) => {
          const sql = getSqlStatement(newValue, true, false);
          if (sql) showSqlPreview(sql.saneStatement, updateHint, false);
          else showSqlPreview("Not a valid value for " + chosenColumn, updateHint, true);
        };

        if (wasNull) {
          editableNode.innerText = "";
        }
        editableNode.contentEditable = true;
        editableNode.focus();
        updateMessageWithSql(wasNull ? "" : originalValue);

        let nullify = false;
        // Enter saves even an unchanged empty value (null to ''), Escape discards any change
        let confirmed = false;
        let cancelled = false;

        const keydownEvent = (ev) => {
          const newValue = editableNode.innerText;
          if (chosenColumnDetail.maxInputLength && newValue.length >= chosenColumnDetail.maxInputLength) {
            if (!validKeyPresses.includes(ev.key)) ev.preventDefault();
          }
          switch (ev.key) {
            case "Enter":
              if (chosenColumnDetail.isNullable && ev.shiftKey) nullify = true;
              confirmed = true;
              ev.preventDefault();
              editableNode.blur();
              break;
            case "Escape":
              cancelled = true;
              editableNode.blur();
              break;
          }
        };

        const keyupEvent = () => {
          if (editableNode.firstChild && editableNode.firstChild.tagName && editableNode.firstChild.tagName.toLowerCase() === "br") {
            editableNode.removeChild(editableNode.firstChild);
          }
          updateMessageWithSql(editableNode.innerText);
        };

        const finishEditing = () => {
          restorePreview();
          editableNode.removeEventListener("keydown", keydownEvent);
          editableNode.removeEventListener("keyup", keyupEvent);
          editableNode.contentEditable = false;

          let newValue = editableNode.innerText;
          // A null cell is emptied for editing: leaving it empty is no change, unless Enter saves it as ''
          const unchanged = cancelled || (wasNull ? (nullify || (newValue === "" && !confirmed)) : (!nullify && newValue === originalValue));
          if (unchanged) {
            restoreCell(editableNode, originalValue, wasNull);
            return;
          }
          if (chosenColumnDetail.maxInputLength && newValue.length > chosenColumnDetail.maxInputLength) {
            newValue = newValue.substring(0, chosenColumnDetail.maxInputLength);
            editableNode.innerText = newValue;
          }

          const sql = getSqlStatement(newValue, false, nullify);
          if (!sql) {
            restoreCell(editableNode, originalValue, wasNull);
            return;
          }

          if (nullify) {
            editableNode.innerText = "null";
            editableNode.classList.add("dt-null");
          } else {
            editableNode.classList.remove("dt-null");
          }

          const value = nullify ? null : (chosenColumnDetail.jsType === "number" ? Number(newValue) : newValue);
          const cell = { row: Number(rowEl.dataset.i), column: chosenColumn, value };
          requestCellUpdate(editableNode, originalValue, wasNull, sql.updateStatement, sql.bindings, cell);
        };

        editableNode.addEventListener("blur", (ev) => { ev.stopPropagation(); finishEditing(); }, { once: true });
        editableNode.addEventListener("keydown", keydownEvent);
        editableNode.addEventListener("keyup", keyupEvent);
      });

      // ----- new row: typed in place, written with an INSERT --------------
      let draft = null;

      // Names Db2 folds to upper case need no quotes
      function sqlName(name) {
        return /^[A-Z_#@$][A-Z0-9_#@$]*$/.test(name) ? name : '"' + name.replace(/"/g, '""') + '"';
      }

      // undefined = left empty, so the column gets its default
      function draftValue(cell) {
        if (cell.isNull) return null;
        const text = cell.node.innerText;
        return text === "" ? undefined : text;
      }

      function buildInsertStatement() {
        const names = [], markers = [], literals = [], bindings = [];
        for (const cell of draft.cells) {
          const value = draftValue(cell);
          if (value === undefined) continue;
          names.push(sqlName(cell.detail.name));
          if (value === null) {
            markers.push("NULL");
            literals.push("NULL");
          } else if (cell.detail.jsType === "number") {
            const number = value.trim();
            if (!isNumeric(number)) return { error: cell.detail.name + " needs a number" };
            markers.push("?");
            literals.push(number);
            bindings.push(number);
          } else {
            markers.push("?");
            literals.push("'" + value.replace(/'/g, "''") + "'");
            bindings.push(value);
          }
        }
        if (names.length === 0) return { error: "Enter a value in at least one column" };
        const start = "INSERT INTO " + updateTable.table + " (" + names.join(", ") + ") VALUES (";
        return { statement: start + markers.join(", ") + ")", saneStatement: start + literals.join(", ") + ")", bindings };
      }

      function showDraftPreview() {
        if (!draft) return;
        const sql = buildInsertStatement();
        showSqlPreview(sql.error || sql.saneStatement, "Enter to insert, Shift+Enter for null, Escape to cancel", !!sql.error);
      }

      function focusDraft() {
        // The first editable cell on screen, which may not be the first one in draft.cells once columns are moved
        if (draft) draft.rowEl.querySelector('.dt-draft-value[contenteditable="true"]')?.focus();
      }

      function setDraftEditable(editable) {
        draft.rowEl.classList.toggle("dt-pending", !editable);
        draft.cells.forEach((cell) => { cell.node.contentEditable = editable ? "true" : "false"; });
      }

      // Shift+Enter switches a nullable column between null and its default
      function toggleDraftNull(cell) {
        cell.isNull = !cell.isNull;
        cell.node.replaceChildren();
        cell.node.classList.toggle("dt-null", cell.isNull);
        cell.node.dataset.placeholder = cell.isNull ? "null" : "default";
        showDraftPreview();
      }

      function attachDraftCell(cell) {
        const node = cell.node;
        node.addEventListener("keydown", (ev) => {
          switch (ev.key) {
            case "Enter":
              ev.preventDefault();
              if (!ev.shiftKey) commitDraftRow();
              else if (cell.detail.isNullable) toggleDraftNull(cell);
              return;
            case "Escape":
              ev.preventDefault();
              discardDraftRow();
              return;
          }
          const max = cell.detail.maxInputLength;
          const typing = ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey;
          if (max && typing && node.innerText.length >= max && window.getSelection().isCollapsed) ev.preventDefault();
        });
        node.addEventListener("input", () => {
          // Emptying a cell can leave a <br> behind, which would hide the placeholder
          if (node.childNodes.length === 1 && node.firstChild.nodeName === "BR") node.replaceChildren();
          if (node.textContent !== "" && cell.isNull) {
            cell.isNull = false;
            node.classList.remove("dt-null");
            node.dataset.placeholder = "default";
          }
          showDraftPreview();
        });
        node.addEventListener("focus", showDraftPreview);
        // Keeps formatting out of the cell
        node.addEventListener("paste", (ev) => {
          ev.preventDefault();
          document.execCommand("insertText", false, ev.clipboardData ? ev.clipboardData.getData("text/plain") : "");
        });
      }

      openDraftRow = function () {
        if (draft) {
          focusDraft();
          return;
        }

        const rowEl = document.createElement("div");
        rowEl.className = "dt-row dt-draft";
        const cells = [];
        const cellEls = MODEL.columns.map((col, index) => {
          const cellEl = document.createElement("div");
          cellEl.className = "dt-c" + (col.align !== "left" ? " " + col.align : "");
          cellEl.dataset.c = String(index);
          const node = document.createElement("div");
          node.className = "dt-draft-value";
          const detail = updateTable.columns.find((c) => c.name === col.id);
          if (detail && detail.insertable !== false) {
            node.contentEditable = "true";
            node.spellcheck = false;
            node.dataset.placeholder = "default";
            cells.push({ detail, node, isNull: false });
          } else {
            node.classList.add("dt-draft-fixed");
            node.textContent = detail ? "generated" : "default";
          }
          cellEl.appendChild(node);
          return cellEl;
        });
        if (cells.length === 0) return;
        appendInColumnOrder(rowEl, cellEls);
        const filler = document.createElement("div");
        filler.className = "dt-c dt-filler";
        rowEl.appendChild(filler);

        // On top, so rows still streaming in don't push it away
        grid.insertBefore(rowEl, grid.querySelector(":scope > .dt-row"));
        draft = { rowEl, cells, pendingId: undefined };
        cells.forEach(attachDraftCell);
        el("gridScroll").scrollTop = 0;
        focusDraft();
        showDraftPreview();
      };

      function commitDraftRow() {
        if (!draft || draft.pendingId) return;
        const sql = buildInsertStatement();
        if (sql.error) {
          showDraftPreview();
          return;
        }
        const id = ++cellCounter;
        draft.pendingId = id;
        setDraftEditable(false);
        vscode.postMessage({ command: "insert", id, statement: sql.statement, bindings: sql.bindings });
      }

      discardDraftRow = function () {
        if (!draft) return;
        draft.rowEl.remove();
        draft = null;
        showIdleHint();
      };

      // On failure the row stays, so the values can be fixed
      handleInsertResponse = function (id, success) {
        if (!draft || draft.pendingId !== id) return;
        if (success) {
          discardDraftRow();
        } else {
          draft.pendingId = undefined;
          setDraftEditable(true);
          focusDraft();
          showDraftPreview();
        }
      };

      showIdleHint();
    })();

    // ----- primary row action (double click) ------------------------
    (function () {
      // Editable cells already react to clicks; controls inside a cell keep their own.
      const IGNORED = ".dt-hoverable, button, a, input, textarea, select";

      function primaryRowOf(e) {
        if (!(e.target instanceof Element) || e.target.closest(IGNORED)) return null;
        const rowEl = e.target.closest(".dt-row");
        return rowEl && rowEl.dataset.primary ? rowEl : null;
      }

      grid.addEventListener("dblclick", (e) => {
        const rowEl = primaryRowOf(e);
        if (!rowEl) return;
        window.getSelection()?.removeAllRanges();
        vscode.postMessage({ command: "rowAction", actionId: rowEl.dataset.primary, row: Number(rowEl.dataset.i) });
      });

      // A double click would otherwise select the word under the pointer.
      grid.addEventListener("mousedown", (e) => {
        if (e.detail > 1 && primaryRowOf(e)) e.preventDefault();
      });
    })();

    // ----- cell selection and copy ----------------------------------
    // Click selects a cell, a drag or Shift+click a block, Ctrl/Cmd+click adds or removes a cell,
    // Ctrl/Cmd+A selects every shown cell. Ctrl/Cmd+C copies them as tab-separated text, which
    // spreadsheets paste into cells. Text selected inside one cell is still copied as text.
    const cellSelection = (function setupCellSelection() {
      const IGNORED = "button, a, input, textarea, select, [contenteditable='true']";
      // "i:c" keys (row index : column index) of cells added with Ctrl+click
      const committed = new Set();
      // Block being picked, between two corner cells. Kept as cells, so it follows moved columns.
      let active = null;
      let allSelected = false;
      let dragging = false;

      function cellOf(target) {
        if (!(target instanceof Element) || target.closest(IGNORED)) return null;
        const cell = target.closest(".dt-c");
        if (!cell || cell.classList.contains("dt-filler") || cell.dataset.c === undefined) return null;
        const rowEl = cell.parentElement;
        if (!rowEl || !rowEl.classList.contains("dt-row") || rowEl.classList.contains("dt-draft")) return null;
        return { i: Number(rowEl.dataset.i), c: Number(cell.dataset.c) };
      }

      const keyOf = (cell) => cell.i + ":" + cell.c;
      const sameCell = (a, b) => a.i === b.i && a.c === b.c;

      function shownRows() {
        return Array.from(grid.querySelectorAll(":scope > .dt-row:not(.dt-draft)"));
      }

      function hasSelection() {
        return allSelected || committed.size > 0 || active !== null;
      }

      function hasTextSelection() {
        const selection = window.getSelection();
        return !!selection && !selection.isCollapsed && selection.toString() !== "";
      }

      function isTyping() {
        const focused = document.activeElement;
        if (!focused || focused === document.body) return false;
        return focused.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(focused.tagName) || focused.tagName.startsWith("VSCODE-");
      }

      function blockKeys(range, rows) {
        const positions = new Map(rows.map((rowEl, p) => [Number(rowEl.dataset.i), p]));
        const r1 = positions.get(range.anchor.i);
        const r2 = positions.get(range.focus.i);
        const c1 = columnOrder.indexOf(range.anchor.c);
        const c2 = columnOrder.indexOf(range.focus.c);
        if (r1 === undefined || r2 === undefined || c1 < 0 || c2 < 0) return [];
        const keys = [];
        for (let p = Math.min(r1, r2); p <= Math.max(r1, r2); p++) {
          for (let q = Math.min(c1, c2); q <= Math.max(c1, c2); q++) keys.push(rows[p].dataset.i + ":" + columnOrder[q]);
        }
        return keys;
      }

      function selectedKeys(rows) {
        const keys = new Set(committed);
        if (active) blockKeys(active, rows).forEach((key) => keys.add(key));
        return keys;
      }

      function isSelected(cell) {
        return allSelected || selectedKeys(shownRows()).has(keyOf(cell));
      }

      function paint() {
        grid.querySelectorAll(":scope > .dt-row > .dt-sel").forEach((node) => node.classList.remove("dt-sel"));
        grid.classList.toggle("dt-all-selected", allSelected);
        if (allSelected || (!active && committed.size === 0)) return;

        const rows = shownRows();
        const rowsByIndex = new Map(rows.map((rowEl) => [rowEl.dataset.i, rowEl]));
        selectedKeys(rows).forEach((key) => {
          const [i, c] = key.split(":");
          const cell = rowsByIndex.get(i)?.querySelector(':scope > [data-c="' + c + '"]');
          if (cell) cell.classList.add("dt-sel");
        });
      }

      function clear() {
        committed.clear();
        active = null;
        allSelected = false;
        dragging = false;
        grid.classList.remove("dt-selecting");
        paint();
      }

      function selectOnly(cell) {
        committed.clear();
        allSelected = false;
        active = { anchor: cell, focus: cell };
      }

      // Values are quoted like CSV when they hold a tab, line break or quote, which spreadsheets understand on paste
      function tsvValue(value) {
        const text = value === null || value === undefined ? "" : String(value);
        return /[\\t\\n\\r"]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
      }

      /** The selected cells as lines of tab-separated values: the rows and columns holding a selected cell, in the order shown */
      function selectionText(withHeaders) {
        const rows = shownRows();
        let columns;
        let lines;
        if (allSelected) {
          columns = columnOrder.slice();
          lines = rows.map((rowEl) => ({ rowEl, cells: null }));
        } else {
          const perRow = new Map();
          const selectedColumns = new Set();
          selectedKeys(rows).forEach((key) => {
            const [i, c] = key.split(":").map(Number);
            selectedColumns.add(c);
            if (!perRow.has(i)) perRow.set(i, new Set());
            perRow.get(i).add(c);
          });
          columns = columnOrder.filter((c) => selectedColumns.has(c));
          lines = rows.filter((rowEl) => perRow.has(Number(rowEl.dataset.i))).map((rowEl) => ({ rowEl, cells: perRow.get(Number(rowEl.dataset.i)) }));
        }
        if (!lines.length || !columns.length) return null;

        const wireRows = new Map(MODEL.rows.map((row) => [row.i, row]));
        let count = 0;
        const text = lines.map(({ rowEl, cells }) => {
          const wireRow = wireRows.get(Number(rowEl.dataset.i));
          return columns.map((c) => {
            if (cells && !cells.has(c)) return "";
            count++;
            return tsvValue(wireRow ? wireRow.k[c] : "");
          }).join("\\t");
        });
        if (withHeaders) {
          text.unshift(columns.map((c) => tsvValue((MODEL.columns[c]?.title ?? "").replace(/\\s*\\n\\s*/g, " "))).join("\\t"));
        }
        return { text: text.join("\\n"), count };
      }

      function copy(withHeaders) {
        if (!withHeaders && hasTextSelection()) {
          vscode.postMessage({ command: "copyText", text: window.getSelection().toString() });
          return;
        }
        const result = selectionText(withHeaders);
        if (result) vscode.postMessage({ command: "copyText", text: result.text, cells: result.count });
      }

      grid.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        const cell = cellOf(e.target);
        if (!cell) return;

        if (e.shiftKey && active) {
          // Extends the block instead of selecting text
          e.preventDefault();
          allSelected = false;
          active.focus = cell;
        } else if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          if (allSelected) {
            shownRows().forEach((rowEl) => columnOrder.forEach((c) => committed.add(rowEl.dataset.i + ":" + c)));
            allSelected = false;
          }
          if (active) blockKeys(active, shownRows()).forEach((key) => committed.add(key));
          active = null;
          if (committed.has(keyOf(cell))) {
            committed.delete(keyOf(cell));
          } else {
            active = { anchor: cell, focus: cell };
            dragging = true;
          }
        } else {
          selectOnly(cell);
          dragging = true;
        }
        paint();
      });

      document.addEventListener("mousemove", (e) => {
        if (!dragging) return;
        if ((e.buttons & 1) === 0) {
          dragging = false;
          grid.classList.remove("dt-selecting");
          return;
        }
        const cell = cellOf(e.target);
        if (!cell || !active || sameCell(cell, active.focus)) return;
        active.focus = cell;
        if (!sameCell(cell, active.anchor)) {
          // Past its first cell, a drag selects cells
          grid.classList.add("dt-selecting");
          window.getSelection()?.removeAllRanges();
        }
        paint();
      });

      document.addEventListener("mouseup", () => {
        dragging = false;
        grid.classList.remove("dt-selecting");
      });

      grid.addEventListener("contextmenu", (e) => {
        // Like a spreadsheet, a right-click outside the selection selects the cell under the pointer
        const cell = cellOf(e.target);
        if (cell && !hasTextSelection() && !isSelected(cell)) {
          selectOnly(cell);
          paint();
        }
        // The menu's Copy commands are sent to the table last right-clicked
        vscode.postMessage({ command: "contextMenu" });
      });

      document.addEventListener("keydown", (e) => {
        if (isTyping()) return;
        const modifier = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
        const key = e.key.toLowerCase();
        if (modifier && key === "a") {
          if (!shownRows().length) return;
          e.preventDefault();
          committed.clear();
          active = null;
          allSelected = true;
          window.getSelection()?.removeAllRanges();
          paint();
        } else if (modifier && key === "c") {
          if (!hasSelection() || hasTextSelection()) return;
          e.preventDefault();
          copy(false);
        } else if (e.key === "Escape" && hasSelection()) {
          clear();
        }
      });

      // Edit > Copy, or VS Code's copy command run on the webview
      document.addEventListener("copy", (e) => {
        if (isTyping() || !hasSelection() || hasTextSelection() || !e.clipboardData) return;
        const result = selectionText(false);
        if (!result) return;
        e.clipboardData.setData("text/plain", result.text);
        e.preventDefault();
      });

      clearCellSelection = clear;
      paintCellSelection = paint;
      return { copy };
    })();

    // ----- messages from the extension ----------------------------
    window.addEventListener("message", (event) => {
      const data = event.data || {};
      switch (data.command) {
        case "setSubtitle":
          el("subtitle").textContent = data.text || "";
          break;
        case "setRows":
          MODEL.rows = data.rows;
          if (typeof data.subtitleTemplate === "string") MODEL.subtitleTemplate = data.subtitleTemplate;
          state.page = 1;
          render();
          break;
        case "setColumns":
          setColumns(data.columns);
          break;
        case "resetRows":
          resetStreamingRows();
          break;
        case "appendRows":
          hideLoading();
          state.myQueryId = data.queryId !== undefined ? data.queryId : state.myQueryId;
          state.isFetching = false;
          state.isDone = data.isDone === true;
          state.noMoreRows = state.isDone;
          if (data.rows && data.rows.length) appendRowsToDom(data.rows);
          if (el("search")) el("search").disabled = MODEL.columns.length === 0;
          updateStreamingStatus(data);
          if (MODEL.rows.length === 0) {
            if (MODEL.columns.length === 0) {
              const affected = typeof data.updateCount === "number" && data.updateCount >= 0 ? data.updateCount : 0;
              showStreamingMessage("Statement executed with no result set returned. Rows affected: " + affected, false);
            } else {
              showStreamingMessage(emptyStreamingText(), true);
            }
          } else {
            hideStreamingMessage();
            fetchIfSentinelVisible();
          }
          break;
        case "removeRow":
          removeStreamingRow(data.row);
          break;
        case "cellResponse":
          if (data.id) handleCellResponse(data.id, data.success === true);
          break;
        case "insertResponse":
          if (data.id) handleInsertResponse(data.id, data.success === true);
          break;
        case "requestFetch":
          state.myQueryId = data.queryId !== undefined ? data.queryId : state.myQueryId;
          state.allRows = state.allRows || data.allRows === true;
          if (!state.isFetching) requestFetch(state.allRows);
          break;
        case "requestOpenInEditor":
          postOpenInEditor();
          break;
        case "requestAddRow":
          openDraftRow();
          break;
        case "copySelection":
          cellSelection.copy(data.withHeaders === true);
          break;
        case "setQueryModification":
          setModification(data.text);
          break;
        case "setLoading":
          if (data.text) {
            el("dtLoadingText").textContent = data.text;
            el("dtLoading").style.display = "flex";
          } else {
            hideLoading();
          }
          break;
      }
    });

    if (MODEL.search && el("search")) el("search").value = MODEL.initialQuery;

    if (MODEL.streaming) {
      if (MODEL.loadingText) el("dtLoading").style.display = "flex";
      if (MODEL.columns.length > 0) {
        buildHeader();
        headerBuilt = true;
      }
      el("empty").style.display = "none";
      grid.style.display = "grid";
    } else {
      buildHeader();
      headerBuilt = true;
      render();
    }
  </script>
</body>
</html>`;
}

/** The table last right-clicked: webview context menu commands get no handle on the webview they were opened in */
let lastContextMenuTable: ((message: any) => void) | undefined;

/**
 * Copies the selected cells of the table last right-clicked, as tab-separated values.
 * Contribute it to `webview/context` with `when: dtCells`.
 */
export function copyDataTableSelection(withHeaders: boolean): void {
  lastContextMenuTable?.({ command: `copySelection`, withHeaders });
}

/**
 * Process one message posted by a data table webview. Wire this to whatever
 * carries the webview's messages — a panel's `onDidReceiveMessage`, or a shared
 * view's message router.
 *
 * @param post   how to send a message back to that same webview
 * @returns whether the message belonged to the table — useful when the webview is shared
 */
export async function handleDataTableMessage<T>(
  message: any,
  options: DataTableOptions<T>,
  handlers: DataTableHandlers<T>,
  post: (message: any) => void,
): Promise<boolean> {
  switch (message?.command) {
    case `subtitle`: {
      const fn = typeof options.subtitle === `function` ? options.subtitle : undefined;
      if (fn) {
        post({ command: `setSubtitle`, text: fn(message.shown, message.total) });
      }
      return true;
    }
    case `openInEditor`: {
      const sortColumn = options.columns[message.sortCol];
      await handlers.onOpenInEditor?.({
        query: message.query ?? ``,
        sort: sortColumn ? { columnId: sortColumn.id, direction: message.sortDir } : undefined,
      });
      return true;
    }
    case `fetchRows`: {
      await handlers.onFetchMore?.({ allRows: message.allRows === true, queryId: message.queryId });
      return true;
    }
    case `update`: {
      await handlers.onCellUpdate?.({ id: message.id, statement: message.update, bindings: message.bindings ?? [], cell: message.cell });
      return true;
    }
    case `insert`: {
      await handlers.onRowInsert?.({ id: message.id, statement: message.statement, bindings: message.bindings ?? [] });
      return true;
    }
    case `cancel`: {
      await handlers.onCancel?.();
      return true;
    }
    case `sortChange`: {
      await handlers.onSortChange?.(message.columnId
        ? { columnId: message.columnId, direction: message.direction === `desc` ? `desc` : `asc` }
        : undefined);
      return true;
    }
    case `searchChange`: {
      await handlers.onSearchChange?.({ query: message.query ?? `` });
      return true;
    }
    case `contextMenu`: {
      lastContextMenuTable = post;
      return true;
    }
    case `copyText`: {
      if (typeof message.text === `string`) {
        await vscode.env.clipboard.writeText(message.text);
        const cells = typeof message.cells === `number` ? message.cells : undefined;
        vscode.window.setStatusBarMessage(cells === undefined ? `Copied to clipboard` : `Copied ${cells} cell${cells === 1 ? `` : `s`} to clipboard`, 3000);
      }
      return true;
    }
    case `rowAction`: {
      // Double click on a row: the page only names the action, so check it really is the
      // row's primary one rather than trusting it.
      const row = options.rows[message.row];
      const action = options.actions?.find(a => a.id === message.actionId);
      if (row !== undefined && action?.primary && !action.destructive && (!action.when || action.when(row))) {
        await handlers.onAction?.(action.id, row, rowActionContext(post, options, row));
      }
      return true;
    }
  }

  return false;
}

/**
 * Replace the rows of an open data table without rebuilding the page (keeps the
 * search box focus and text). Pass the same `options` object you rendered with;
 * its `rows` are updated so later row actions resolve against the new data.
 */
export function updateDataTableRows<T>(
  post: (message: any) => void,
  options: DataTableOptions<T>,
  newRows: T[],
): void {
  options.rows = newRows;
  const model = toWire(options, ``);
  post({ command: `setRows`, rows: model.rows, subtitleTemplate: model.subtitleTemplate });
}

/**
 * Push the next page of a `streaming` table's rows without touching already-rendered DOM
 * (no full re-render — avoids O(n²) churn across many pages) or resetting a dragged column
 * width. Pass `meta.columns` on the first call (and again on a title/heading-mode change).
 */
export function appendDataTableRows<T>(
  post: (message: any) => void,
  options: DataTableOptions<T>,
  newRows: T[],
  meta: {
    isDone: boolean;
    /** The query's current id, so the webview's next fetch keeps continuing it instead of restarting */
    queryId?: string;
    columns?: DataTableColumn<T>[];
    executionTimeMs?: number;
    jobId?: string;
    updateCount?: number;
    isCL?:boolean
  },
): void {
  if (meta.columns) {
    updateDataTableColumns(post, options, meta.columns);
  }

  const actions = options.actions ?? [];
  const wrapEditable = options.updatable !== undefined;
  const startIndex = options.rows.length;
  const wireRows = newRows.map((row, i) => rowToWire(row, startIndex + i, options.columns, actions, wrapEditable));
  options.rows.push(...newRows);

  post({
    command: `appendRows`,
    rows: wireRows,
    isDone: meta.isDone,
    queryId: meta.queryId,
    executionTimeMs: meta.executionTimeMs,
    jobId: meta.jobId,
    updateCount: meta.updateCount,
    isCL: meta.isCL
  });
}

/** (Re)build a `streaming` table's header — see {@link appendDataTableRows} for when to call this directly. */
export function updateDataTableColumns<T>(
  post: (message: any) => void,
  options: DataTableOptions<T>,
  newColumns: DataTableColumn<T>[],
): void {
  options.columns = newColumns;
  const streaming = options.streaming === true;
  post({ command: `setColumns`, columns: toWireColumns(newColumns, streaming, streaming && options.serverQuery === true) });
}

/** Tell an updatable table's edited cell whether its `UPDATE` succeeded (reverts the cell text on failure) */
export function postDataTableCellResponse(post: (message: any) => void, id: number, success: boolean): void {
  post({ command: `cellResponse`, id, success });
}

/** Tell an updatable table whether the `INSERT` of its new row succeeded (the row goes away, or stays to be fixed) */
export function postDataTableInsertResponse(post: (message: any) => void, id: number, success: boolean): void {
  post({ command: `insertResponse`, id, success });
}

/** Clears a `streaming` table's rows and shows the loading overlay again, keeping its header — call before a fresh page-1 fetch on a `serverQuery` sort/search change */
export function resetDataTableRows<T>(post: (message: any) => void, options: DataTableOptions<T>): void {
  options.rows = [];
  post({ command: `resetRows` });
}

/** Asks the table to fire {@link DataTableHandlers.onOpenInEditor} with its current state */
export function requestDataTableOpenInEditor(post: (message: any) => void): void {
  post({ command: `requestOpenInEditor` });
}

/** `updatable` only — opens a new row at the top of the table to type its values in; confirming it fires {@link DataTableHandlers.onRowInsert} */
export function requestDataTableAddRow(post: (message: any) => void): void {
  post({ command: `requestAddRow` });
}

/** `serverQuery` only — marks the rows as coming from a modified query, with `text` as tooltip */
export function setDataTableQueryModification(post: (message: any) => void, text: string | undefined): void {
  post({ command: `setQueryModification`, text: text ?? `` });
}

/** Shows the loading overlay with `text`, or hides it when `text` is undefined */
export function setDataTableLoading(post: (message: any) => void, text: string | undefined): void {
  post({ command: `setLoading`, text: text ?? `` });
}
