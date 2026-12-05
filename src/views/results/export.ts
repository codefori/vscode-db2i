import { homedir } from "os";
import { QuickPickItem, Uri, commands, env, window, workspace } from "vscode";
import Configuration from "../../configuration";
import { toXlsx } from "./excel";

export type ExportFormat = `csv` | `json` | `md` | `sql`;

export const EXPORT_FORMATS: Record<ExportFormat, { label: string; language: string }> = {
  csv: { label: `CSV`, language: `csv` },
  json: { label: `JSON`, language: `json` },
  md: { label: `Markdown`, language: `markdown` },
  sql: { label: `SQL`, language: `sql` },
};

/** Rows are arrays in column order, so duplicate column names keep their own values */
export interface ExportTable {
  columns: string[];
  rows: unknown[][];
  /** SQL type of each column */
  types?: (string | undefined)[];
  /** Label (heading) of each column, available with extended metadata */
  labels?: (string | undefined)[];
}

export interface CsvOptions {
  delimiter?: string;
  decimalSeparator?: string;
  /** Use the column labels for the header row instead of the column names */
  useLabels?: boolean;
}

const CSV_DELIMITERS: Record<string, string> = { Comma: `,`, Semicolon: `;`, Tab: `\t` };
const CSV_DECIMAL_SEPARATORS: Record<string, string> = { Period: `.`, Comma: `,` };
const DECIMAL_TYPES = new Set([`DECIMAL`, `NUMERIC`, `DECFLOAT`, `DOUBLE`, `FLOAT`, `REAL`]);

const INSERT_LIMIT = 1000;

export function isExportFormat(value: string): value is ExportFormat {
  return Object.hasOwn(EXPORT_FORMATS, value);
}

export function formatResults(format: ExportFormat, table: ExportTable, csv: CsvOptions = {}): string {
  switch (format) {
    case `csv`: return toCsv(table, csv);
    case `json`: return toJson(table);
    case `md`: return toMarkdown(table);
    case `sql`: return toSqlInserts(table);
  }
}

function formatWithSettings(format: ExportFormat, table: ExportTable): string {
  return formatResults(format, table, {
    delimiter: CSV_DELIMITERS[Configuration.get<string>(`codegen.csvColumnDelimiter`) || `Comma`],
    decimalSeparator: CSV_DECIMAL_SEPARATORS[Configuration.get<string>(`codegen.csvDecimalSeparator`) || `Period`],
    useLabels: Configuration.get<string>(`codegen.csvHeaderSource`) === `Label`,
  });
}

/** Opens the rows in a new untitled editor */
export async function openResultsAs(format: ExportFormat, table: ExportTable) {
  const document = await workspace.openTextDocument({ language: EXPORT_FORMATS[format].language, content: formatWithSettings(format, table) });
  await window.showTextDocument(document);
}

/** Header rows picked for the last Excel export, offered again next time */
let lastExcelHeaders: { includeNames: boolean; includeDescriptions: boolean } | undefined;
let lastExcelFolder: Uri | undefined;

type ExcelHeaderItem = QuickPickItem & { id: `names` | `descriptions` };

/**
 * Multi-select of the header rows. Quick pick items cannot be disabled, so when there are no
 * descriptions their item stays visible with the reason, but checking it is undone right away.
 */
function pickExcelHeaders(columns: string[], hasDescriptions: boolean, previous: { includeNames: boolean; includeDescriptions: boolean }): Promise<readonly ExcelHeaderItem[] | undefined> {
  return new Promise(resolve => {
    const names: ExcelHeaderItem = { id: `names`, label: `Column names`, description: `e.g. ${columns.slice(0, 3).join(`, `)}` };
    const descriptions: ExcelHeaderItem = hasDescriptions
      ? { id: `descriptions`, label: `Column descriptions`, description: `the column labels (headings)` }
      : {
        id: `descriptions`,
        label: `$(circle-slash) Column descriptions`,
        description: `not available`,
        detail: `This result set has no column descriptions. 'Extended metadata' must be set to true in the JDBC configuration.`,
      };

    const quickPick = window.createQuickPick<ExcelHeaderItem>();
    quickPick.title = `Export as Excel`;
    quickPick.placeholder = `Header rows to include above the data (none selected exports the data only)`;
    quickPick.canSelectMany = true;
    quickPick.ignoreFocusOut = true;
    quickPick.items = [names, descriptions];
    quickPick.selectedItems = [
      ...(previous.includeNames ? [names] : []),
      ...(hasDescriptions && previous.includeDescriptions ? [descriptions] : []),
    ];

    let accepted: readonly ExcelHeaderItem[] | undefined;
    quickPick.onDidChangeSelection(selection => {
      if (!hasDescriptions && selection.includes(descriptions)) {
        quickPick.selectedItems = selection.filter(item => item !== descriptions);
      }
    });
    quickPick.onDidAccept(() => {
      accepted = quickPick.selectedItems;
      quickPick.hide();
    });
    quickPick.onDidHide(() => {
      quickPick.dispose();
      resolve(accepted);
    });
    quickPick.show();
  });
}

/** Asks which header rows to include and where to save, then writes the rows to an .xlsx file */
export async function saveResultsAsExcel(table: ExportTable, title?: string) {
  // Labels equal to the names (no extended metadata, or no LABEL ON) would only repeat the name row
  const hasDescriptions = table.labels?.some((label, i) => label?.trim() && label.replace(/\s+/g, ` `).trim() !== table.columns[i]) ?? false;
  const previous = lastExcelHeaders ?? { includeNames: true, includeDescriptions: true };

  const picked = await pickExcelHeaders(table.columns, hasDescriptions, previous);
  if (!picked) return;

  const headers = {
    includeNames: picked.some(item => item.id === `names`),
    includeDescriptions: hasDescriptions && picked.some(item => item.id === `descriptions`),
  };
  // Without descriptions there was no choice to make, so the earlier one is kept
  lastExcelHeaders = { includeNames: headers.includeNames, includeDescriptions: hasDescriptions ? headers.includeDescriptions : previous.includeDescriptions };

  const fileName = `${(title || `results`).replace(/[\\/:*?"<>|\s]+/g, `_`).replace(/^_+|_+$/g, ``).substring(0, 100) || `results`}.xlsx`;
  const folder = lastExcelFolder ?? workspace.workspaceFolders?.[0]?.uri ?? Uri.file(homedir());
  const target = await window.showSaveDialog({
    title: `Export as Excel`,
    defaultUri: Uri.joinPath(folder, fileName),
    filters: { 'Excel Workbook': [`xlsx`] },
    saveLabel: `Export`,
  });
  if (!target) return;
  lastExcelFolder = Uri.joinPath(target, `..`);

  let content: Uint8Array;
  try {
    content = toXlsx(table, { ...headers, sheetName: title });
  } catch (e: any) {
    window.showErrorMessage(`Could not create the Excel file: ${e.message}`);
    return;
  }

  try {
    await workspace.fs.writeFile(target, content);
  } catch (e: any) {
    window.showErrorMessage(`Could not write ${target.fsPath}: ${e.message}`);
    return;
  }

  const rowCount = table.rows.length;
  const choice = await window.showInformationMessage(`Exported ${rowCount} row${rowCount === 1 ? `` : `s`} to ${target.fsPath}.`, `Open`, `Reveal in File Explorer`);
  if (choice === `Open`) {
    await env.openExternal(target);
  } else if (choice === `Reveal in File Explorer`) {
    await commands.executeCommand(`revealFileInOS`, target);
  }
}

const isNull = (value: unknown) => value === null || value === undefined;

function toCsv({ columns, rows, types = [], labels = [] }: ExportTable, { delimiter = `,`, decimalSeparator = `.`, useLabels = false }: CsvOptions): string {
  const quote = (value: unknown) => `"${String(value).replace(/"/g, `""`)}"`;
  const decimal = columns.map((_, i) => DECIMAL_TYPES.has(String(types[i]).toUpperCase()));
  const cell = (value: unknown, i: number) => {
    if (isNull(value)) return ``;
    if (typeof value === `number` || decimal[i]) return quote(String(value).replace(`.`, decimalSeparator));
    return quote(value);
  };

  // Column headings can be up to 3 segments of 20 chars, padded with blanks. Fall back to the name when there is no label
  const header = (column: string, i: number) => (useLabels ? labels[i]?.replace(/\s+/g, ` `).trim() : undefined) || column;

  const lines = [columns.map((column, i) => quote(header(column, i))).join(delimiter)];
  for (const row of rows) {
    lines.push(columns.map((_, i) => cell(row[i], i)).join(delimiter));
  }
  return lines.join(`\n`);
}

function toJson({ columns, rows }: ExportTable): string {
  const objects = rows.map(row => Object.fromEntries(columns.map((column, i) => [column, row[i] ?? null])));
  return JSON.stringify(objects, null, 2);
}

function toMarkdown({ columns, rows }: ExportTable): string {
  const cell = (value: unknown) => isNull(value) ? `NULL` : String(value).replace(/\|/g, `\\|`).replace(/\n/g, ` `);
  const cells = rows.map(row => columns.map((_, i) => cell(row[i])));
  const widths = columns.map((column, i) => cells.reduce((width, row) => Math.max(width, row[i].length), column.length));
  const line = (values: string[]) => `| ${values.map((value, i) => value.padEnd(widths[i])).join(` | `)} |`;

  return [line(columns), line(widths.map(width => `-`.repeat(width))), ...cells.map(line)].join(`\n`);
}

function toSqlInserts({ columns, rows }: ExportTable): string {
  const literal = (value: unknown) => {
    if (isNull(value)) return `null`;
    if (typeof value === `string`) return `'${value.replace(/'/g, `''`)}'`;
    return String(value);
  };

  const statements = Math.ceil(rows.length / INSERT_LIMIT);
  let content = `-- Generated ${statements} insert statement${statements === 1 ? `` : `s`}\n\n`;

  for (let start = 0; start < rows.length; start += INSERT_LIMIT) {
    const values = rows.slice(start, start + INSERT_LIMIT).map(row => `  (${columns.map((_, i) => literal(row[i])).join(`, `)})`);
    content += [
      `insert into TABLE (`,
      `  ${columns.join(`, `)}`,
      `) values `,
      values.join(`,\n`),
    ].join(`\n`) + `;\n`;
  }

  return content;
}
