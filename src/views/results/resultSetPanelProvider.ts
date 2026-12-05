import { CancellationToken, ProgressLocation, WebviewPanel, WebviewView, WebviewViewProvider, WebviewViewResolveContext, commands, env, window } from "vscode";

import { CLMessage, ColumnMetaData, QueryResult, SqlCLCommandResult } from "@ibm/mapepire-js";
import { Query } from "@ibm/mapepire-js/dist/src/query";
import { openResultSetPanel, setCancelButtonVisibility, updatePanelEditMode } from ".";
import { JobManager } from "../../config";
import Configuration from "../../configuration";
import { isGeneratedColumn } from "../../database/crud";
import Statement from "../../database/statement";
import Table from "../../database/table";
import Document from "../../language/sql/document";
import { ObjectRef, StatementType } from "../../language/sql/types";
import { TableColumn } from "../../types";
import {
  BasicColumn,
  DataTableColumn,
  DataTableHandlers,
  DataTableOptions,
  DataTableRowAction,
  DataTableRowActionContext,
  UpdatableInfo,
  appendDataTableRows,
  handleDataTableMessage,
  postDataTableCellResponse,
  postDataTableInsertResponse,
  registerDataTable,
  renderDataTable,
  requestDataTableAddRow,
  requestDataTableOpenInEditor,
  resetDataTableRows,
  setDataTableLoading,
  setDataTableQueryModification,
  updateDataTableColumns,
  updateDataTableRows,
} from "../html/dataTable";
import { updateStatusBar } from "../jobManager/statusBar";
import { resultColumnDetails } from "./columnDetails";
import { statementDone } from "./editorUi";
import { EXPORT_FORMATS, ExportFormat, ExportTable, openResultsAs, saveResultsAsExcel } from "./export";
import * as html from "./html";
import { describeParameters, inlineParameters } from "./parameterInfo";
import { RESULT_ROW_ACTIONS, buildDeleteStatement } from "./rowChanges";

export type SqlParameter = string | number;

export interface ScrollerOptions {
  uiId?: string;
  basicSelect: string;
  parameters?: SqlParameter[];
  /** Marker names, undefined for `?` */
  parameterNames?: (string | undefined)[];
  isCL?: boolean;
  queryId?: string;
  withCancel?: boolean;
  ref?: ObjectRef;
  /** Table of a SELECT run without `update:`, so it can be re-run as updatable */
  editableRef?: ObjectRef;
  title?: string;
  listing?: ResultSetListing<any>;
}

/** `updatable`: rows can be edited, added and deleted. `available`: the statement can be re-run as updatable. */
export type ResultEditMode = `updatable` | `available`;

/** A result set shown with its own columns and row actions (MTIs, advised indexes, …). Its rows are objects keyed by column name. */
export interface ResultSetListing<T> {
  heading: string;
  /** Column ids must be the SQL column names */
  columns: (columnMetaData: ColumnMetaData[]) => DataTableColumn<T>[];
  actions?: DataTableRowAction<T>[];
  onAction?: DataTableHandlers<T>[`onAction`];
  loadingText?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  noRowsMessage?: string;
}

/** Toolbar actions of a data table listing */
export interface DataTableExtras<T> {
  sql?: string;
  reload?: () => Promise<T[]>;
  /** Columns for reloaded rows, when they depend on the rows */
  columns?: (rows: T[]) => DataTableColumn<T>[];
}

export type ResultSetHost = `view` | `panel`;

type Request = {
  query?: Query<any>,
  clExec?: SqlCLCommandResult
};

/** State of the shown result set, carried as is when it moves into an editor tab */
interface ResultSetSession {
  options: ScrollerOptions;
  /** Statement run before sort/search wrapping (with RRN when updatable) */
  baseSelect: string;
  updatable?: UpdatableInfo;
  serverQuery: boolean;
  sort?: { columnId: string; direction: "asc" | "desc" };
  search: string;
  dtOptions: DataTableOptions<any[]>;
  columnMetaData?: any[];
  isDone: boolean;
  executionTimeMs?: number;
  jobId?: string;
}

interface DataTableSession {
  title: string;
  tableId: string;
  options: DataTableOptions<any>;
  handlers: DataTableHandlers<any>;
  extras: DataTableExtras<any>;
}
const CL_COLUMNS: DataTableColumn<CLMessage>[] = ["Id", "Severity", "Type", "Text", "Help", "Timestamp"]
  .map((name, i) => ({
    id: name,
    title: name,
    value: (row) => {
      switch (i) {
        case 1: return row.severity;
        case 2: return row.type;
        case 3: return row.text;
        case 4: return row.help;
        case 5: return new Date(row.time).toLocaleString();
        default: return row.id;
      }
    },
    headerDetails: [],
    sortable: false
  }));

/** SQL column heading display mode, from the `resultsets.columnHeadings` setting */
function resultColumnTitle(column: any, columnHeadings: string): string {
  switch (columnHeadings) {
    case `Name`: return column.name;
    case `Both`: return column.name === column.label ? column.name : `${column.name}\n${column.label}`;
    default: return column.label;
  }
}

/** Types Db2 does not allow in an ORDER BY (SQL0134 / SQL20353) */
const UNSORTABLE_TYPES = new Set([
  `BLOB`, `CLOB`, `DBCLOB`, `NCLOB`, `XML`, `SQLXML`, `DATALINK`,
]);

/** Builds the data table's columns from a query's SQL column metadata (rows are plain `row[i]` arrays — `isTerseResults: true`) */
function buildResultColumns(columnMetaData: any[], columnHeadings: string): DataTableColumn<any[]>[] {
  return columnMetaData.map((column, i) => ({
    id: column.name,
    title: resultColumnTitle(column, columnHeadings),
    value: (row: any[]) => row[i],
    headerDetails: resultColumnDetails(column),
    sortable: !UNSORTABLE_TYPES.has(String(column.type).toUpperCase()),
  }));
}

function buildListingColumns(listing: ResultSetListing<any>, columnMetaData: ColumnMetaData[]): DataTableColumn<any>[] {
  const unsortable = new Set(columnMetaData.filter(c => UNSORTABLE_TYPES.has(String(c.type).toUpperCase())).map(c => c.name));
  return listing.columns(columnMetaData).map(column => unsortable.has(column.id) ? { ...column, sortable: false } : column);
}

/** Types a "search all columns" `CAST(... AS VARCHAR(...))` can't meaningfully apply to */
const SEARCH_EXCLUDED_TYPES = new Set([
  `BLOB`, `CLOB`, `DBCLOB`, `NCLOB`, `VARBIN`, `VARBINARY`, `BINARY`, `GRAPHIC`, `VARGRAPHIC`, `ROWID`, `DATALINK`, `XML`, `SQLXML`,
]);

/** A CALL's result set can't be wrapped in `SELECT * FROM (...)`, so it can't be sorted or searched server-side */
function isProcedureCall(sql: string): boolean {
  try {
    return new Document(sql).statements[0]?.type === StatementType.Call;
  } catch {
    return /^\s*call\b/i.test(sql);
  }
}

/** Double-quotes an identifier for interpolation into generated SQL, escaping embedded `"` (unlike `Statement.delimName`, which doesn't) */
function quoteIdent(id: string): string {
  return `"${id.replace(/"/g, `""`)}"`;
}

/** Escapes `\`, `%` and `_` in user-typed search text so it can't act as a LIKE wildcard once bound */
function escapeLikeText(text: string): string {
  return text.replace(/\\/g, `\\\\`).replace(/%/g, `\\%`).replace(/_/g, `\\_`);
}

/** SQL sent for the session's sort/search state. `inlineSearch` writes the searched text as a literal instead of binding it. */
function buildQueryText(session: ResultSetSession, inlineSearch = false): { sql: string; params: SqlParameter[] } {
  const baseParams = session.options.parameters ?? [];
  if (!session.sort && !session.search) {
    return { sql: session.baseSelect, params: baseParams };
  }

  const params: SqlParameter[] = [...baseParams];
  let sql = `SELECT * FROM (${session.baseSelect}) AS "DTQ"`;

  if (session.search && session.columnMetaData) {
    // A listing can hide columns
    const shown = new Set(session.dtOptions.columns.map(c => c.id));
    const searchable = session.columnMetaData.filter((c: any) => shown.has(c.name) && !SEARCH_EXCLUDED_TYPES.has(String(c.type).toUpperCase()));
    if (searchable.length > 0) {
      const likeText = `%${escapeLikeText(session.search)}%`;
      const pattern = inlineSearch ? `'${likeText.replace(/'/g, `''`)}'` : `?`;
      // Cast to CCSID 37
      const clauses = searchable.map((c: any) => {
        if (!inlineSearch) params.push(likeText);
        return `UPPER(CAST(${quoteIdent(c.name)} AS VARCHAR(1024) CCSID 37)) LIKE UPPER(CAST(${pattern} AS VARCHAR(1024) CCSID 37)) ESCAPE '\\'`;
      });
      sql += ` WHERE ${clauses.join(` OR `)}`;
    }
  }

  if (session.sort) {
    const index = (session.columnMetaData ?? []).findIndex((c: any) => c.name === session.sort!.columnId);
    if (index >= 0) {
      sql += ` ORDER BY ${index + 1} ${session.sort.direction === `desc` ? `DESC` : `ASC`}`;
    }
  }

  return { sql, params };
}

function describeModification(session: ResultSetSession, sql: string): string | undefined {
  if (!session.sort && !session.search) return undefined;

  const lines: string[] = [];
  if (session.search) {
    lines.push(`Filtered: rows with "${session.search}" in any column`);
  }
  if (session.sort) {
    lines.push(`Sorted: by ${session.sort.columnId} ${session.sort.direction === `desc` ? `descending` : `ascending`}`);
  }
  lines.push(``, `Statement run:`, sql);
  return lines.join(`\n`);
}

export class ResultSetPanelProvider implements WebviewViewProvider {
  _view: WebviewView | WebviewPanel | undefined;
  loadingState: boolean = false;
  currentRequest?: Request;
  lastScrollerOptions: ScrollerOptions | undefined;
  /** Routes the webview's messages while it shows a data table instead of the idle placeholder */
  private messageRouter: ((message: any) => Promise<boolean> | void) | undefined;
  private tableRegistration: { dispose(): void } | undefined;
  private session: ResultSetSession | undefined;
  private tableSession: DataTableSession | undefined;
  private fetchingEpoch: number | undefined;
  /** Bumped on every restart so a superseded in-flight fetch can drop its stale result */
  private requestEpoch = 0;
  /** Resolved when a fetch ends or the shown result changes */
  private fetchWaiters: (() => void)[] = [];
  /** Shows the add-row or make-updatable toolbar action */
  editMode: ResultEditMode | undefined;

  constructor(readonly host: ResultSetHost = `view`) { }

  endRequest() {
    if (this.currentRequest?.query) {
      const hostJob = this.currentRequest.query.getHostJob();
      if (hostJob && hostJob.getStatus() === "busy") {
        // We are assuming the job is the same here.
        commands.executeCommand(`vscode-db2i.statement.cancel`, hostJob.id);
      }
      this.currentRequest.query.close();
    }
  }

  // Toolbar actions are always enabled, so each one checks whether it applies

  retrieveMoreRows(allRows?: boolean) {
    if (!this.session) {
      window.showInformationMessage(this.tableSession ? `All rows are already shown.` : `There is no result set to retrieve rows for.`);
      return;
    }

    if (this.session.isDone) {
      window.showInformationMessage(`All rows have already been retrieved.`);
      return;
    }

    this.requestFetch(allRows === true);
  }

  private requestFetch(allRows: boolean) {
    this._view?.webview.postMessage({
      command: `requestFetch`,
      allRows,
      queryId: this.currentRequest?.query?.getId()
    });
  }

  async refresh() {
    if (this.tableSession) {
      if (this.tableSession.extras.reload) {
        await this.reloadDataTable(this.tableSession);
      } else {
        window.showInformationMessage(`This table cannot be refreshed.`);
      }
    } else if (this.lastScrollerOptions) {
      // Close the current query if it exists
      if (this.currentRequest) {
        await this.currentRequest.query?.close();
        this.currentRequest = undefined;
      }
      // Re-run the query with the same options
      await this.setScrolling(this.lastScrollerOptions);
    } else {
      window.showInformationMessage(`There is no statement to refresh.`);
    }
  }

  async copySql() {
    const session = this.session;
    const current = session && (session.sort || session.search) ? buildQueryText(session, true).sql : undefined;
    const statement = current ?? this.lastScrollerOptions?.basicSelect;
    const sql = this.tableSession
      ? this.tableSession.extras.sql
      : statement && inlineParameters(statement, session?.options.parameters ?? this.lastScrollerOptions?.parameters);
    if (sql) {
      await env.clipboard.writeText(sql);
      window.setStatusBarMessage(`SQL statement copied to clipboard`, 3000);
    } else {
      window.showInformationMessage(`There is no SQL statement to copy.`);
    }
  }

  async exportResults(format: ExportFormat) {
    const table = await this.getRowsToExport(EXPORT_FORMATS[format].label);
    if (table) {
      await openResultsAs(format, table);
    }
  }

  async exportToExcel() {
    const title = this.tableSession?.title ?? this.session?.options.title ?? this.session?.options.ref?.object.name;
    const table = await this.getRowsToExport(`Excel`);
    if (table) {
      await saveResultsAsExcel(table, title);
    }
  }

  private async getRowsToExport(formatLabel: string): Promise<ExportTable | undefined> {
    const session = this.session;
    const tableSession = this.tableSession;
    const dtOptions = session?.dtOptions ?? tableSession?.options;

    if (!dtOptions || dtOptions.columns.length === 0) {
      window.showInformationMessage(`There are no results to open.`);
      return;
    }

    if (session && !session.isDone) {
      const loaded = dtOptions.rows.length;
      const choice = await window.showQuickPick([
        { label: `All rows`, detail: `Retrieves the remaining rows first`, allRows: true },
        { label: `Loaded rows only`, detail: `${loaded} row${loaded === 1 ? `` : `s`}`, allRows: false },
      ], { title: `Export as ${formatLabel}`, prompt: `Not all rows have been retrieved yet. Which rows would you like to export?` });

      if (!choice || (choice.allRows && !await this.retrieveAllRows(session))) return;
    }

    if (this.session !== session || this.tableSession !== tableSession) return;

    if (dtOptions.rows.length === 0) {
      window.showInformationMessage(`There are no rows to open.`);
      return;
    }

    const columns = dtOptions.columns;
    const metaData: any[] = session?.columnMetaData ?? [];
    const columnMeta = columns.map((column, i) => metaData[i]?.name === column.id ? metaData[i] : metaData.find(meta => meta.name === column.id));
    return {
      columns: columns.map(column => column.id),
      types: columnMeta.map(meta => meta?.type),
      labels: columnMeta.map(meta => meta?.label),
      rows: dtOptions.rows.map(row => columns.map(column => column.value(row))),
    };
  }

  /** Retrieves the rest of the rows through the table, so it shows them too. False when cancelled or the result changed. */
  private retrieveAllRows(session: ResultSetSession): Thenable<boolean> {
    return window.withProgress({ location: ProgressLocation.Notification, title: `Retrieving all rows...`, cancellable: true }, async (_progress, token) => {
      const cancellation = token.onCancellationRequested(() => this.settleFetchWaiters());
      try {
        while (this.session === session && !session.isDone && !token.isCancellationRequested) {
          const fetched = new Promise<void>(resolve => this.fetchWaiters.push(resolve));
          // Ignored by the table while it is fetching, so ask again once that fetch ends
          this.requestFetch(true);
          await fetched;
        }
        return this.session === session && session.isDone;
      } finally {
        cancellation.dispose();
      }
    });
  }

  private settleFetchWaiters() {
    const waiters = this.fetchWaiters;
    this.fetchWaiters = [];
    waiters.forEach(resolve => resolve());
  }

  addRow() {
    if (this.session?.updatable) {
      requestDataTableAddRow(msg => this._view?.webview.postMessage(msg));
    } else {
      window.showInformationMessage(`Rows can only be added to an updatable result set.`);
    }
  }

  /** Re-runs the statement as if it had the `update:` prefix */
  async makeUpdatable() {
    const options = this.session?.options;
    if (!options?.editableRef || this.session?.updatable) {
      window.showInformationMessage(`This result set cannot be made updatable.`);
      return;
    }
    await this.rerun({ ...options, ref: options.editableRef });
  }

  /** Re-runs the statement without the `update:` prefix */
  async exitEditMode() {
    const options = this.session?.options;
    if (!options || !this.session?.updatable) {
      window.showInformationMessage(`This result set is not in edit mode.`);
      return;
    }
    await this.rerun({ ...options, ref: undefined });
  }

  private async rerun(options: ScrollerOptions) {
    if (this.currentRequest) {
      await this.currentRequest.query?.close();
      this.currentRequest = undefined;
    }
    await this.setScrolling(options);
  }

  private setEditMode(mode: ResultEditMode | undefined) {
    if (this.editMode === mode) return;
    this.editMode = mode;
    if (this.host === `view`) {
      commands.executeCommand(`setContext`, `vscode-db2i:resultSetEditMode`, mode);
    } else {
      updatePanelEditMode(this);
    }
  }

  moveToEditor() {
    if (this.host !== `view`) return;

    if (this._view && (this.session || this.tableSession)) {
      requestDataTableOpenInEditor(msg => this._view?.webview.postMessage(msg));
    } else {
      window.showInformationMessage(`There is no result to move into the editor area.`);
    }
  }

  resolveWebviewView(webviewView: WebviewView | WebviewPanel, context?: WebviewViewResolveContext, _token?: CancellationToken) {
    this._view = webviewView;

    this._view.onDidDispose(() => {
      this._view = undefined;
      this.setRouter(undefined);
      this.endRequest();
    });

    webviewView.webview.options = {
      // Allow scripts in the webview
      enableScripts: true,
    };

    webviewView.webview.html = html.getLoadingHTML();

    this._view.webview.onDidReceiveMessage(async (message) => {
      await this.messageRouter?.(message);
    });
  }

  async ensureActivation() {
    let currentLoop = 0;
    while (!this._view && currentLoop < 15) {
      await this.focus();
      await delay(100);
      currentLoop += 1;
    }

    if (this._view && 'show' in this._view) {
      this._view.show(true);
    }

  }

  async focus() {
    if (!this._view) {
      // Weird one. Kind of a hack. _view.show doesn't work yet because it's not initialized.
      // But, we can call a VS Code API to focus on the tab, which then
      // 1. calls resolveWebviewView
      // 2. sets this._view
      await commands.executeCommand(`vscode-db2i.resultset.focus`);
    }
  }

  async setLoadingText(content: string, focus = true) {
    this.setRouter(undefined);
    this.lastScrollerOptions = undefined;

    if (focus) {
      await this.focus();
    }

    if (this._view) {
      if (!this.loadingState) {
        this._view.webview.html = html.getLoadingHTML();
        this.loadingState = true;
      }

      html.setLoadingText(this._view.webview, content);
    }
  }

  /** Update the result table column headings based on the configuration setting */
  async updateHeader() {
    const session = this.session;
    if (this._view && session?.columnMetaData && !session.options.listing) {
      const columns = buildResultColumns(session.columnMetaData, Configuration.get<string>(`resultsets.columnHeadings`) || 'Name');
      updateDataTableColumns(msg => this._view?.webview.postMessage(msg), session.dtOptions, columns);
    }
  }

  async setScrolling(options: ScrollerOptions) {
    this.setRouter(undefined);
    this.requestEpoch++;

    this.loadingState = false;
    await this.focus();

    if (options.ref) {
      await this.setLoadingText(`Running statement...`, false);
    }

    this.lastScrollerOptions = { ...options };

    let basicSelect = options.basicSelect;
    let updatable: UpdatableInfo | undefined;

    if (options.ref) {
      const schema = options.ref.object.schema || options.ref.object.system;
      if (schema) {
        const goodSchema = Statement.delimName(schema, true);
        const goodName = Statement.delimName(options.ref.object.name || '', true);

        try {
          const isPartitioned = await Table.isPartitioned(goodSchema, goodName);
          if (!isPartitioned) {
            let tableInfo: TableColumn[] = [];

            if ([`SESSION`, `QTEMP`].includes(goodSchema)) {
              tableInfo = await Table.getSessionItems(goodName);
            } else {
              tableInfo = await Table.getItems(
                goodSchema,
                goodName
              );
            }

            const uneditableTypes = [`VARBIN`, `BINARY`, `ROWID`, `DATALINK`, `DBCLOB`, `BLOB`, `GRAPHIC`]

            if (tableInfo.length > 0) {
              let currentColumns: BasicColumn[] | undefined;

              // Rows are identified by the primary or unique key (like the generated CRUD statements), else by the identity column, else by RRN
              const isSessionTable = [`SESSION`, `QTEMP`].includes(goodSchema);
              const keyColumns = !isSessionTable && Configuration.get<boolean>(`schemaBrowser.crudUseKeyColumns`) !== false
                ? await Table.getKeyColumns(goodSchema, goodName)
                : [];
              const usableKey = keyColumns.length > 0 && keyColumns.every(name => tableInfo.some(column => column.COLUMN_NAME === name && !uneditableTypes.includes(column.DATA_TYPE)));

              currentColumns = tableInfo
                .filter((column) => !uneditableTypes.includes(column.DATA_TYPE))
                .map((column) => ({
                  name: column.COLUMN_NAME,
                  jsType: column.NUMERIC_PRECISION ? `number` : `asString`,
                  useInWhere: usableKey ? keyColumns.includes(column.COLUMN_NAME) : column.IS_IDENTITY === `YES`,
                  isNullable: column.IS_NULLABLE === `Y`,
                  maxInputLength: column.CHARACTER_MAXIMUM_LENGTH,
                  insertable: !isGeneratedColumn(column),
                }));

              if (!currentColumns.some(c => c.useInWhere)) {
                const cName = options.ref.alias || `t`;

                // Support for using a custom column list
                const selectClauseStart = basicSelect.toLowerCase().indexOf(`select `);
                const fromClauseStart = basicSelect.toLowerCase().indexOf(`from`);
                let possibleColumnList: string | undefined;

                possibleColumnList = `${cName}.*`;
                if (fromClauseStart > 0) {
                  possibleColumnList = basicSelect.substring(0, fromClauseStart);
                  if (selectClauseStart >= 0) {
                    possibleColumnList = possibleColumnList.substring(selectClauseStart + 7);

                    if (possibleColumnList.trim() === `*`) {
                      possibleColumnList = `${cName}.*`;
                    }
                  }
                }

                // We need to override the input statement if they want to do updatable
                const whereClauseStart = basicSelect.toLowerCase().indexOf(`where`);
                let fromWhereClause: string | undefined;

                if (whereClauseStart > 0) {
                  fromWhereClause = basicSelect.substring(whereClauseStart);
                }

                basicSelect = `select rrn(${cName}) as RRN, ${possibleColumnList} from ${schema}.${options.ref.object.name} as ${cName} ${fromWhereClause || ``}`;
                currentColumns = [{ name: `RRN`, jsType: `number`, isNullable: false, useInWhere: true, insertable: false }, ...currentColumns];
              }

              updatable = {
                table: schema + `.` + options.ref.object.name,
                columns: currentColumns
              };
            }
          }
        } catch (e: any) {
          window.showErrorMessage(`Table may not be updatable. This sometimes happens if you're Db2 for i PTF levels are not up to date: ${e.message}`);
        }
      }
    }

    this.startSession({
      options: this.lastScrollerOptions,
      baseSelect: basicSelect,
      updatable,
      // Excludes CL and CALL (not a SELECT) and explain-with-run (its `queryId` ties it to an existing engine run).
      serverQuery: !options.isCL && options.queryId === undefined && !isProcedureCall(basicSelect),
      search: ``,
      dtOptions: { columns: [], rows: [] },
      isDone: false,
    });
  }

  /** Shows a result set moved from another provider, continuing its open query without re-running it */
  adoptResultSet(session: ResultSetSession, request?: Request) {
    this.lastScrollerOptions = { ...session.options };
    this.loadingState = false;
    this.startSession(session, request);
  }

  private startSession(from: ResultSetSession, carriedRequest?: Request) {
    const carried = carriedRequest !== undefined;
    const carriedRows = carried ? from.dtOptions.rows : [];
    const inEditor = this.host === `panel`;
    const listing = from.options.listing;
    const updatable = from.updatable;
    const columnNames = () => (session.columnMetaData ?? []).map((column: any) => column.name);

    const rowActions: DataTableRowAction<any[]>[] | undefined = listing
      ? listing.actions
      : updatable && [{ id: RESULT_ROW_ACTIONS.delete, destructive: true, when: row => buildDeleteStatement(updatable, columnNames(), row) !== undefined }];

    const session: ResultSetSession = {
      ...from,
      dtOptions: {
        title: listing?.heading ?? from.options.basicSelect.replace(/\s+/g, ` `).trim(),
        columns: carried ? from.dtOptions.columns : [],
        rows: [],
        actions: rowActions,
        search: from.serverQuery,
        searchPlaceholder: listing?.searchPlaceholder,
        initialQuery: from.search,
        emptyMessage: listing?.emptyMessage ?? `No rows match the search.`,
        noRowsMessage: listing?.noRowsMessage,
        sort: from.sort,
        info: describeParameters(from.options.parameters ?? [], from.options.parameterNames),
        streaming: true,
        awaitingRows: carried,
        serverQuery: from.serverQuery,
        cancellable: from.options.withCancel === true || inEditor,
        updatable: from.updatable,
        resizable: true,
        collapsedInitialWidth: Configuration.get<boolean>(`collapsedResultSet`) ? `200px` : undefined,
        loadingText: listing?.loadingText ?? (from.options.isCL ? `Running CL command ${from.baseSelect}...` : `Running statement...`),
      },
    };
    const dtOptions = session.dtOptions;
    const options = session.options;

    this.currentRequest = carriedRequest;
    if (carried) this.requestEpoch++;

    const post = (msg: any) => this._view?.webview.postMessage(msg);
    let columnsSent = dtOptions.columns.length > 0;

    /** Restart the stream from page 1 with the current sort/search state applied */
    const restartQuery = () => {
      this.requestEpoch++;
      this.currentRequest?.query?.close();
      this.currentRequest = undefined;
      session.isDone = false;
      resetDataTableRows(post, dtOptions);
      post({ command: `requestFetch`, allRows: false });
    };

    const addToHistory = (statement: string, bindings: SqlParameter[]) => {
      const substatement = bindings.length
        ? `bind: ${bindings.map(binding => typeof binding === 'string' ? `'${binding}'` : String(binding)).join(', ')}`
        : undefined;
      commands.executeCommand(`vscode-db2i.queryHistory.prepend`, statement, substatement);
    };

    const deleteRow = async (row: any[], table: DataTableRowActionContext) => {
      const sql = updatable ? buildDeleteStatement(updatable, columnNames(), row) : undefined;
      if (!updatable || !sql) return;

      const choice = await window.showWarningMessage(
        `Delete this row from ${updatable.table}?`,
        { modal: true, detail: inlineParameters(sql.statement, sql.bindings) },
        `Delete`,
      );
      // The result may have been re-run while asking
      if (choice !== `Delete` || this.session !== session || !dtOptions.rows.includes(row)) return;

      try {
        await JobManager.runSQL(sql.statement, { parameters: sql.bindings });
        addToHistory(sql.statement, sql.bindings);
        table.removeRow();
      } catch (e: any) {
        window.showWarningMessage(e.message);
      }
    };

    const handlers: DataTableHandlers<any[]> = {
      onFetchMore: async ({ allRows, queryId }) => {
        const myEpoch = this.requestEpoch;

        if (this.currentRequest) {
          // If we get a request for a new query, then we need to close the old one
          if (this.currentRequest && this.currentRequest.query?.getId() === undefined || this.currentRequest.query?.getId() !== queryId) {
            // This is a new query, so we need to clean up the old one
            await this.currentRequest.query?.close();
            this.currentRequest = undefined;
          }
        }

        this.fetchingEpoch = myEpoch;
        try {
          let request: Request | undefined = this.currentRequest;
          if (request === undefined) {
            if (options.isCL) {
              setCancelButtonVisibility(true);
              const clExec = await JobManager.runCL(session.baseSelect)
              this.currentRequest = request = { clExec };
              setCancelButtonVisibility(false);
              appendDataTableRows(post, dtOptions as any, clExec.data, {
                isDone: true,
                queryId: clExec.id,
                columns: CL_COLUMNS,
                executionTimeMs: clExec.execution_time,
                jobId: session.jobId,
                updateCount: 0,
                isCL: true
              });
              session.isDone = true;
              return;
            }
            else {
              const { sql, params } = buildQueryText(session);
              const query = await JobManager.getPagingStatement(sql, { parameters: params, isTerseResults: !listing });
              // Superseded by a restart while preparing
              if (myEpoch !== this.requestEpoch) {
                query.close();
                return;
              }
              request = this.currentRequest = { query };
              if (session.serverQuery) {
                setDataTableQueryModification(post, describeModification(session, sql));
              }
            }
          }

          if (request.query && request.query?.getState() !== "RUN_DONE") {
            setCancelButtonVisibility(true);
            let queryResults: QueryResult<any> | undefined = undefined;
            let executionTime: number | undefined;

            let rowsToFetch = Configuration.get<number>('resultsets.rowsToFetch') || 100;
            if (request.query.getState() == "RUN_MORE_DATA_AVAILABLE") {
              // 2147483647 is NOT arbitrary. On the server side, this is processed as a Java
              // int. This is the largest number available without overflow (Integer.MAX_VALUE)
              rowsToFetch = allRows === true ? 2147483647 : rowsToFetch;
              queryResults = await request.query.fetchMore(rowsToFetch);
            }
            else {
              const startTime = performance.now();
              queryResults = await request.query.execute(rowsToFetch);
              executionTime = performance.now() - startTime;
              session.executionTimeMs = executionTime;

              if (options.uiId) {
                statementDone(options.uiId, { paramsOut: queryResults.output_parms });
              }
            }

            // A restart may have superseded this fetch while it was in flight — drop it.
            if (myEpoch !== this.requestEpoch) return;

            const jobId = request.query.getHostJob().id;

            let columns: DataTableColumn<any[]>[] | undefined;
            // Statements without a result set have no columns
            const columnMetaData = queryResults.metadata?.columns;
            if (!columnsSent && columnMetaData) {
              columns = listing
                ? buildListingColumns(listing, columnMetaData)
                : buildResultColumns(columnMetaData, Configuration.get<string>(`resultsets.columnHeadings`) || 'Name');
              columnsSent = true;
              session.columnMetaData = columnMetaData;
            }

            appendDataTableRows(post, dtOptions, queryResults.data ?? [], {
              isDone: queryResults.is_done,
              queryId: request.query.getId(),
              columns,
              executionTimeMs: executionTime,
              jobId,
              updateCount: queryResults.update_count,
            });
            session.isDone = queryResults.is_done;
            session.jobId = jobId;
          }

        } catch (e: any) {
          if (myEpoch === this.requestEpoch) this.setError(e.message);
        } finally {
          if (this.fetchingEpoch === myEpoch) this.fetchingEpoch = undefined;
          // Also on a superseded fetch's early return, unless a newer fetch now owns the button
          if (this.fetchingEpoch === undefined) setCancelButtonVisibility(false);
          updateStatusBar();
          this.settleFetchWaiters();
        }
      },

      onCellUpdate: async ({ id, statement, bindings }) => {
        try {
          await JobManager.runSQL(statement, { parameters: bindings });
          addToHistory(statement, bindings);
          postDataTableCellResponse(post, id, true);
          // Re-run, so the rows show what the database stored (triggers, row change timestamps, conversions)
          if (this.session === session) restartQuery();
        } catch (e: any) {
          postDataTableCellResponse(post, id, false);
          window.showWarningMessage(e.message);
        }
      },

      onRowInsert: async ({ id, statement, bindings }) => {
        try {
          await JobManager.runSQL(statement, { parameters: bindings });
          addToHistory(statement, bindings);
          postDataTableInsertResponse(post, id, true);
          // Re-run, so the row shows what the database filled in (RRN, defaults, identity)
          if (this.session === session) restartQuery();
        } catch (e: any) {
          postDataTableInsertResponse(post, id, false);
          window.showWarningMessage(e.message);
        }
      },

      onCancel: () => { this.endRequest(); },

      onSortChange: async (sort) => {
        if (!session.serverQuery || !session.columnMetaData) return;
        session.sort = sort;
        restartQuery();
      },

      onSearchChange: async ({ query }) => {
        if (!session.serverQuery || !session.columnMetaData) return;
        session.search = query.trim();
        restartQuery();
      },

      onOpenInEditor: () => this.moveResultSetToEditor(session),

      onAction: listing
        ? listing.onAction
        : async (actionId, row, table) => {
          if (actionId === RESULT_ROW_ACTIONS.delete) await deleteRow(row, table);
        },
    };

    const registration = rowActions?.length ? registerDataTable(dtOptions, handlers, post) : undefined;
    this.setRouter(message => handleDataTableMessage(message, dtOptions, handlers, post), registration);
    this.session = session;
    // Not offered again when `update:` was tried and the table turned out not to be updatable
    this.setEditMode(updatable ? `updatable` : options.editableRef && !options.ref ? `available` : undefined);

    if (this._view) {
      this._view.webview.html = renderDataTable(dtOptions, registration?.id);
      this.loadingState = false;

      if (carried) {
        appendDataTableRows(post, dtOptions, carriedRows, {
          isDone: session.isDone,
          queryId: carriedRequest.query?.getId(),
          executionTimeMs: session.executionTimeMs,
          jobId: session.jobId,
        });
        if (session.serverQuery) {
          setDataTableQueryModification(post, describeModification(session, buildQueryText(session).sql));
        }
      } else {
        this._view.webview.postMessage({ command: `requestFetch`, allRows: false, queryId: options.queryId });
      }
    }
  }

  private moveResultSetToEditor(session: ResultSetSession) {
    if (this.session !== session || this.host !== `view`) return;

    if (this.fetchingEpoch === this.requestEpoch) {
      window.showInformationMessage(`Rows are still being fetched. Try again once they are shown.`);
      return;
    }

    // The editor tab owns the query from now on
    const request = this.currentRequest;
    this.currentRequest = undefined;
    this.session = undefined;
    this.requestEpoch++;

    const target = openResultSetPanel(session.options.title || `SQL Results`);
    target.adoptResultSet(session, request);

    this.clear();
  }

  /**
   * Show a data table listing (MTIs, locks, …) instead of a result set. In the view, the
   * "Move into Editor" action reopens it as an editor tab and empties the view.
   */
  async showDataTable<T>(options: DataTableOptions<T>, handlers: DataTableHandlers<T> = {}, extras: DataTableExtras<T> = {}): Promise<void> {
    const title = options.title ?? `Results`;

    const tableHandlers: DataTableHandlers<T> = {
      ...handlers,
      onOpenInEditor: state => {
        if (this.host !== `view` || this.tableSession !== tableSession) return;

        const target = openResultSetPanel(title);
        target.showDataTable({ ...options, initialQuery: state.query, sort: state.sort ?? options.sort }, handlers, extras);
        this.clear();
      }
    };

    this.dropResultSet();

    const post = (msg: any) => this._view?.webview.postMessage(msg);
    const registration = registerDataTable(options, handlers, post);
    const tableSession: DataTableSession = { title, tableId: registration.id, options, handlers, extras };
    this.setRouter(
      message => handleDataTableMessage(message, options, tableHandlers, post),
      registration,
    );
    this.tableSession = tableSession;

    if (this.host === `view`) {
      await this.ensureActivation();
    }

    if (this._view) {
      this._view.webview.html = renderDataTable(options, registration.id);
    }
  }

  async showDataTableLoading(text: string): Promise<void> {
    this.dropResultSet();
    if (this.host === `view`) {
      await this.ensureActivation();
    }
    await this.setLoadingText(text, false);
  }

  private dropResultSet() {
    this.endRequest();
    this.currentRequest = undefined;
    this.requestEpoch++;
    this.loadingState = false;
    this.lastScrollerOptions = undefined;
  }

  private async reloadDataTable(tableSession: DataTableSession) {
    const reload = tableSession.extras.reload;
    if (!reload) return;

    const post = (msg: any) => this._view?.webview.postMessage(msg);
    setDataTableLoading(post, `Refreshing ${tableSession.title}...`);

    try {
      const rows = await reload();
      if (this.tableSession !== tableSession) return;

      const options = tableSession.options;
      const columns = tableSession.extras.columns?.(rows);
      const sameColumns = !columns || columns.map(c => c.id).join(`\0`) === options.columns.map(c => c.id).join(`\0`);

      if (sameColumns) {
        updateDataTableRows(post, options, rows);
        setDataTableLoading(post, undefined);
      } else if (this._view) {
        options.columns = columns;
        options.rows = rows;
        this._view.webview.html = renderDataTable(options, tableSession.tableId);
      }
    } catch (e: any) {
      if (this.tableSession === tableSession) setDataTableLoading(post, undefined);
      window.showErrorMessage(e.message);
    }
  }

  setError(error: string) {
    this.setRouter(undefined);
    this.loadingState = false;
    // TODO: pretty error
    if (this._view) {
      this._view.webview.html = `<p>${error}</p>`;
    }
  }

  clear() {
    this.setRouter(undefined);
    this.lastScrollerOptions = undefined;
    this.requestEpoch++;
    this.endRequest();
    this.currentRequest = undefined;

    if (this.host === `panel` && this._view) {
      // Editor tabs are never reused
      (this._view as WebviewPanel).dispose();
    } else if (this._view) {
      this._view.webview.html = ``;
    }
  }

  private setRouter(router: ((message: any) => Promise<boolean> | void) | undefined, registration?: { dispose(): void }) {
    this.messageRouter = router;
    this.tableRegistration?.dispose();
    this.tableRegistration = registration;
    this.session = undefined;
    this.tableSession = undefined;
    this.settleFetchWaiters();
    this.setEditMode(undefined);
  }
}

function delay(t: number, v?: number) {
  return new Promise(resolve => setTimeout(resolve, t, v));
}
