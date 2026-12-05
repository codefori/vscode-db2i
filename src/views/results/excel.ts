import { deflateRawSync } from "zlib";
import type { ExportTable } from "./export";

/** Header rows written above the data */
export interface ExcelOptions {
  /** Row with the column names */
  includeNames?: boolean;
  /** Row with the column labels (descriptions), available with extended metadata */
  includeDescriptions?: boolean;
  sheetName?: string;
}

/** Excel worksheet limits */
export const EXCEL_MAX_ROWS = 1_048_576;
export const EXCEL_MAX_COLUMNS = 16_384;
const EXCEL_MAX_CELL_TEXT = 32_767;
/** Digits Excel keeps in a number; longer values are written as text so they are not rounded */
const EXCEL_MAX_DIGITS = 15;

const NUMERIC_TYPES = new Set([`SMALLINT`, `INTEGER`, `INT`, `BIGINT`, `DECIMAL`, `NUMERIC`, `DECFLOAT`, `DOUBLE`, `FLOAT`, `REAL`]);
const NUMBER_PATTERN = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** Width sizing only samples the first rows, so huge results stay fast */
const WIDTH_SAMPLE_ROWS = 1000;
const MIN_WIDTH = 8;
const MAX_WIDTH = 60;

const STYLE_HEADER = 1;

/** Builds an .xlsx workbook with one worksheet holding the table */
export function toXlsx({ columns, rows, types = [], labels = [] }: ExportTable, { includeNames = true, includeDescriptions = false, sheetName = `Results` }: ExcelOptions = {}): Uint8Array {
  // Without the name row, a column without a label would have no heading at all
  const description = (column: string, i: number) => labels[i]?.replace(/\s+/g, ` `).trim() || (includeNames ? `` : column);

  const headerRows: string[][] = [];
  if (includeNames) headerRows.push(columns);
  if (includeDescriptions) headerRows.push(columns.map(description));

  const rowCount = headerRows.length + rows.length;
  if (rowCount > EXCEL_MAX_ROWS) {
    throw new Error(`An Excel worksheet holds at most ${EXCEL_MAX_ROWS.toLocaleString()} rows, but the export has ${rowCount.toLocaleString()}.`);
  }
  if (columns.length > EXCEL_MAX_COLUMNS) {
    throw new Error(`An Excel worksheet holds at most ${EXCEL_MAX_COLUMNS.toLocaleString()} columns, but the export has ${columns.length.toLocaleString()}.`);
  }

  const name = sanitizeSheetName(sheetName);
  const numeric = columns.map((_, i) => NUMERIC_TYPES.has(String(types[i]).toUpperCase()));
  const letters = columns.map((_, i) => columnLetters(i));

  const sheetRows: string[] = [];
  headerRows.forEach((values, r) => {
    const rowNumber = r + 1;
    sheetRows.push(`<row r="${rowNumber}">${values.map((value, i) => value ? textCell(`${letters[i]}${rowNumber}`, value, STYLE_HEADER) : ``).join(``)}</row>`);
  });
  rows.forEach((row, r) => {
    const rowNumber = headerRows.length + r + 1;
    sheetRows.push(`<row r="${rowNumber}">${columns.map((_, i) => dataCell(`${letters[i]}${rowNumber}`, row[i], numeric[i])).join(``)}</row>`);
  });

  const lastCell = `${letters[letters.length - 1] ?? `A`}${Math.max(rowCount, 1)}`;
  const headerCount = headerRows.length;
  // The filter buttons go on the last header row
  const filterRange = headerCount > 0 && columns.length > 0 ? `A${headerCount}:${lastCell}` : undefined;

  const sheetViews = headerCount > 0
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerCount}" topLeftCell="A${headerCount + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft"/></sheetView></sheetViews>`
    : `<sheetViews><sheetView workbookViewId="0"/></sheetViews>`;

  const widths = columnWidths(columns.length, [...headerRows, ...rows.slice(0, WIDTH_SAMPLE_ROWS)]);
  const cols = widths.length > 0
    ? `<cols>${widths.map((width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`).join(``)}</cols>`
    : ``;

  const sheet = [
    XML_DECLARATION,
    `<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">`,
    `<dimension ref="A1:${lastCell}"/>`,
    sheetViews,
    `<sheetFormatPr defaultRowHeight="15"/>`,
    cols,
    `<sheetData>${sheetRows.join(``)}</sheetData>`,
    filterRange ? `<autoFilter ref="${filterRange}"/>` : ``,
    `</worksheet>`,
  ].join(``);

  const absoluteRange = filterRange?.replace(/([A-Z]+)(\d+)/g, `$$$1$$$2`);
  const workbook = [
    XML_DECLARATION,
    `<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">`,
    `<bookViews><workbookView/></bookViews>`,
    `<sheets><sheet name="${escapeXml(name)}" sheetId="1" r:id="rId1"/></sheets>`,
    absoluteRange ? `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${escapeXml(name.replace(/'/g, `''`))}'!${absoluteRange}</definedName></definedNames>` : ``,
    `</workbook>`,
  ].join(``);

  return zip([
    { name: `[Content_Types].xml`, content: CONTENT_TYPES },
    { name: `_rels/.rels`, content: ROOT_RELS },
    { name: `xl/workbook.xml`, content: workbook },
    { name: `xl/_rels/workbook.xml.rels`, content: WORKBOOK_RELS },
    { name: `xl/styles.xml`, content: STYLES },
    { name: `xl/worksheets/sheet1.xml`, content: sheet },
  ]);
}

/** Zero-based column index to its letters: 0 → A, 26 → AA */
export function columnLetters(index: number): string {
  let letters = ``;
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + (n - 1) % 26) + letters;
  }
  return letters;
}

/** Sheet names are 1 to 31 characters, without `[]:*?/\` and not starting or ending with `'` */
function sanitizeSheetName(name: string): string {
  const clean = name.replace(/[\[\]:*?\/\\\s]+/g, ` `).trim().replace(/^'+|'+$/g, ``).substring(0, 31).trim();
  return clean || `Results`;
}

function dataCell(ref: string, value: unknown, numericColumn: boolean): string {
  if (value === null || value === undefined) return ``;

  if (typeof value === `boolean`) return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;

  if (typeof value === `number` && Number.isFinite(value)) return `<c r="${ref}"><v>${value}</v></c>`;

  // Large decimals and BIGINTs can arrive as strings
  if (numericColumn && typeof value === `string`) {
    const text = value.trim();
    if (NUMBER_PATTERN.test(text) && significantDigits(text) <= EXCEL_MAX_DIGITS) {
      return `<c r="${ref}"><v>${Number(text)}</v></c>`;
    }
  }

  return textCell(ref, typeof value === `object` ? JSON.stringify(value) : String(value));
}

function textCell(ref: string, text: string, style?: number): string {
  const value = text.length > EXCEL_MAX_CELL_TEXT ? text.substring(0, EXCEL_MAX_CELL_TEXT) : text;
  return `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ``}><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
}

function significantDigits(number: string): number {
  return number.replace(/[eE].*$/, ``).replace(/[^\d]/g, ``).replace(/^0+/, ``).length;
}

/** Character widths of the longest value per column, within sensible bounds */
function columnWidths(count: number, rows: unknown[][]): number[] {
  const widths: number[] = new Array(count).fill(MIN_WIDTH);
  for (const row of rows) {
    for (let i = 0; i < count; i++) {
      const value = row[i];
      if (value === null || value === undefined) continue;
      const longestLine = String(value).split(`\n`).reduce((max, line) => Math.max(max, line.length), 0);
      widths[i] = Math.max(widths[i], Math.min(MAX_WIDTH, longestLine + 2));
    }
  }
  return widths;
}

// Characters XML 1.0 does not allow, even escaped
const INVALID_XML_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/g;

function escapeXml(text: string): string {
  return text
    .replace(INVALID_XML_CHARS, ``)
    .replace(/&/g, `&amp;`)
    .replace(/</g, `&lt;`)
    .replace(/>/g, `&gt;`)
    .replace(/"/g, `&quot;`);
}

const XML_DECLARATION = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;
const NS_MAIN = `http://schemas.openxmlformats.org/spreadsheetml/2006/main`;
const NS_REL = `http://schemas.openxmlformats.org/officeDocument/2006/relationships`;

const CONTENT_TYPES = XML_DECLARATION +
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  `<Default Extension="xml" ContentType="application/xml"/>` +
  `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
  `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
  `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
  `</Types>`;

const ROOT_RELS = XML_DECLARATION +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/>` +
  `</Relationships>`;

const WORKBOOK_RELS = XML_DECLARATION +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="${NS_REL}/worksheet" Target="worksheets/sheet1.xml"/>` +
  `<Relationship Id="rId2" Type="${NS_REL}/styles" Target="styles.xml"/>` +
  `</Relationships>`;

// Style 0 is the default, style 1 (STYLE_HEADER) is bold
const STYLES = XML_DECLARATION +
  `<styleSheet xmlns="${NS_MAIN}">` +
  `<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>` +
  `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
  `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>` +
  `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
  `</styleSheet>`;

// --- Minimal zip writer (deflate, no zip64) ---

interface ZipEntry {
  name: string;
  content: string;
}

const ZIP_MAX_SIZE = 0xFFFFFFFF;

function zip(entries: ZipEntry[]): Uint8Array {
  const { time, date } = dosDateTime(new Date());
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, `utf8`);
    const data = Buffer.from(entry.content, `utf8`);
    const compressed = deflateRawSync(data);
    const crc = crc32(data);

    if (data.length > ZIP_MAX_SIZE || offset > ZIP_MAX_SIZE) {
      throw new Error(`The export is too large for an Excel file.`);
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    // Extra field, comment, disk, internal and external attributes stay 0
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, compressed);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }

  const centralSize = centrals.reduce((size, part) => size + part.length, 0);
  if (offset + centralSize > ZIP_MAX_SIZE) {
    throw new Error(`The export is too large for an Excel file.`);
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, ...centrals, end]);
}

function dosDateTime(now: Date) {
  return {
    time: (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2),
    date: ((Math.max(now.getFullYear(), 1980) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(),
  };
}

let crcTable: Uint32Array | undefined;

export function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }

  let crc = 0xFFFFFFFF;
  for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
