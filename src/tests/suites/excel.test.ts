import { inflateRawSync } from 'zlib';
import { expect, test } from 'vitest';
import { EXCEL_MAX_ROWS, columnLetters, crc32, toXlsx } from '../../views/results/excel';

/** Reads the entries of a zip through its central directory, checking each CRC */
function unzip(data: Uint8Array): Record<string, string> {
  const buffer = Buffer.from(data);
  const end = buffer.length - 22;
  expect(buffer.readUInt32LE(end)).toBe(0x06054b50);

  const count = buffer.readUInt16LE(end + 10);
  let position = buffer.readUInt32LE(end + 16);
  const files: Record<string, string> = {};

  for (let i = 0; i < count; i++) {
    expect(buffer.readUInt32LE(position)).toBe(0x02014b50);
    const crc = buffer.readUInt32LE(position + 16);
    const compressedSize = buffer.readUInt32LE(position + 20);
    const nameLength = buffer.readUInt16LE(position + 28);
    const offset = buffer.readUInt32LE(position + 42);
    const name = buffer.toString(`utf8`, position + 46, position + 46 + nameLength);

    const localNameLength = buffer.readUInt16LE(offset + 26);
    const start = offset + 30 + localNameLength;
    const content = inflateRawSync(buffer.subarray(start, start + compressedSize));
    expect(crc32(content)).toBe(crc);

    files[name] = content.toString(`utf8`);
    position += 46 + nameLength;
  }

  return files;
}

const sheetOf = (data: Uint8Array) => unzip(data)[`xl/worksheets/sheet1.xml`];

const table = {
  columns: [`ID`, `NAME`, `PRICE`],
  types: [`INTEGER`, `VARCHAR`, `DECIMAL`],
  labels: [`Customer            Number`, `NAME`, undefined],
  rows: [
    [1, `Ann <&> "B"`, `12.50`],
    [2, null, 3.25],
  ],
};

test('Column letters', () => {
  expect(columnLetters(0)).toBe(`A`);
  expect(columnLetters(25)).toBe(`Z`);
  expect(columnLetters(26)).toBe(`AA`);
  expect(columnLetters(701)).toBe(`ZZ`);
  expect(columnLetters(702)).toBe(`AAA`);
  expect(columnLetters(16383)).toBe(`XFD`);
});

test('CRC-32', () => {
  expect(crc32(Buffer.from(`123456789`))).toBe(0xCBF43926);
});

test('Excel workbook parts', () => {
  const files = unzip(toXlsx(table));
  expect(Object.keys(files).sort()).toEqual([
    `[Content_Types].xml`,
    `_rels/.rels`,
    `xl/_rels/workbook.xml.rels`,
    `xl/styles.xml`,
    `xl/workbook.xml`,
    `xl/worksheets/sheet1.xml`,
  ]);
  expect(files[`xl/workbook.xml`]).toContain(`<sheet name="Results" sheetId="1" r:id="rId1"/>`);
});

test('Excel with column names and descriptions', () => {
  const sheet = sheetOf(toXlsx(table, { includeNames: true, includeDescriptions: true }));

  expect(sheet).toContain(`<row r="1"><c r="A1" t="inlineStr" s="1"><is><t xml:space="preserve">ID</t></is></c>`);
  // Whitespace in labels is collapsed, and a column without a label gets no description
  expect(sheet).toContain(`<row r="2"><c r="A2" t="inlineStr" s="1"><is><t xml:space="preserve">Customer Number</t></is></c><c r="B2" t="inlineStr" s="1"><is><t xml:space="preserve">NAME</t></is></c></row>`);
  // Data starts under both header rows, which are frozen with the filter on the last one
  expect(sheet).toContain(`<row r="3"><c r="A3"><v>1</v></c>`);
  expect(sheet).toContain(`<pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/>`);
  expect(sheet).toContain(`<autoFilter ref="A2:C4"/>`);
  expect(sheet).toContain(`<dimension ref="A1:C4"/>`);
});

test('Excel cell values', () => {
  const sheet = sheetOf(toXlsx(table));

  expect(sheet).toContain(`<c r="B2" t="inlineStr"><is><t xml:space="preserve">Ann &lt;&amp;&gt; &quot;B&quot;</t></is></c>`);
  // A decimal returned as a string is still a number
  expect(sheet).toContain(`<c r="C2"><v>12.5</v></c>`);
  // Nulls are empty cells
  expect(sheet).toContain(`<row r="3"><c r="A3"><v>2</v></c><c r="C3"><v>3.25</v></c></row>`);
});

test('Excel keeps text that only looks like a number', () => {
  const sheet = sheetOf(toXlsx({
    columns: [`CODE`, `BIG`, `FLAG`, `TEXT`],
    types: [`CHAR`, `DECIMAL`, `BOOLEAN`, `VARCHAR`],
    rows: [[`00123`, `12345678901234567.89`, true, `a\x01b`]],
  }, { includeNames: false }));

  expect(sheet).toContain(`<c r="A1" t="inlineStr"><is><t xml:space="preserve">00123</t></is></c>`);
  // More digits than Excel can hold
  expect(sheet).toContain(`<c r="B1" t="inlineStr"><is><t xml:space="preserve">12345678901234567.89</t></is></c>`);
  expect(sheet).toContain(`<c r="C1" t="b"><v>1</v></c>`);
  // Control characters are not allowed in XML
  expect(sheet).toContain(`<t xml:space="preserve">ab</t>`);
});

test('Excel without header rows', () => {
  const files = unzip(toXlsx(table, { includeNames: false, includeDescriptions: false }));
  const sheet = files[`xl/worksheets/sheet1.xml`];

  expect(sheet).toContain(`<row r="1"><c r="A1"><v>1</v></c>`);
  expect(sheet).not.toContain(`<pane`);
  expect(sheet).not.toContain(`<autoFilter`);
  expect(files[`xl/workbook.xml`]).not.toContain(`definedName`);
});

test('Excel with descriptions only falls back to the column name', () => {
  const sheet = sheetOf(toXlsx(table, { includeNames: false, includeDescriptions: true }));
  expect(sheet).toContain(`<c r="C1" t="inlineStr" s="1"><is><t xml:space="preserve">PRICE</t></is></c>`);
});

test('Excel sheet name', () => {
  expect(unzip(toXlsx(table, { sheetName: `[MYLIB/MYTABLE]: a very long table name here` }))[`xl/workbook.xml`])
    .toContain(`<sheet name="MYLIB MYTABLE a very long table"`);
  expect(unzip(toXlsx(table, { sheetName: `''` }))[`xl/workbook.xml`]).toContain(`<sheet name="Results"`);
});

test('Excel row limit', () => {
  const rows = { length: EXCEL_MAX_ROWS } as unknown as unknown[][];
  expect(() => toXlsx({ columns: [`ID`], rows })).toThrow(/at most 1/);
});
