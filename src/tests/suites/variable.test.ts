import { describe, expect, test } from 'vitest';
import { checkValue, describeType, getReadExpression, getSetStatement, hasConstantDefault, toLiteral, VariableDetails } from '../../database/variable';

const variable = (details: Partial<VariableDetails> = {}): VariableDetails => ({
  dataType: `VARCHAR`, length: 50, readOnly: false, ...details
});

describe(`Global variables`, () => {
  test(`Type`, () => {
    expect(describeType(variable())).toBe(`VARCHAR(50)`);
    expect(describeType(variable({ dataType: `DECIMAL`, length: 11, scale: 2 }))).toBe(`DECIMAL(11, 2)`);
    expect(describeType(variable({ dataType: `INTEGER`, length: 4, scale: 0 }))).toBe(`INTEGER`);
    expect(describeType(variable({ dataType: `DECFLOAT`, length: 16 }))).toBe(`DECFLOAT(34)`);
    expect(describeType(variable({ dataType: `TIMESTAMP`, length: 10, timestampPrecision: 6 }))).toBe(`TIMESTAMP(6)`);
    expect(describeType(variable({ dataType: `DISTINCT`, distinctType: `LIB.MONEY` }))).toBe(`LIB.MONEY`);
  });

  test(`Constant defaults`, () => {
    for (const defaultExpression of [undefined, ``, `NULL`, `0`, `-1.5`, `.5`, `1E10`, `'text'`, `'it''s'`, `X'C1'`, `DATE '2026-01-01'`, `true`]) {
      expect(hasConstantDefault(variable({ defaultExpression })), defaultExpression).toBe(true);
    }
  });

  test(`Defaults that have to be evaluated`, () => {
    for (const defaultExpression of [`CURRENT TIMESTAMP`, `LIB.GETVALUE('A')`, `(SELECT MAX(ID) FROM T)`, `'A' CONCAT LIB.F('B')`, `OTHERVAR`, `1 + F(2)`]) {
      expect(hasConstantDefault(variable({ defaultExpression })), defaultExpression).toBe(false);
    }
  });

  test(`Reading`, () => {
    expect(getReadExpression(`LIB.V`, variable())).toBe(`cast(LIB.V as varchar(32000))`);
    expect(getReadExpression(`LIB.V`, variable({ dataType: `BIGINT` }))).toBe(`varchar(LIB.V)`);
    expect(getReadExpression(`LIB.V`, variable({ dataType: `DATE` }))).toBe(`char(LIB.V, ISO)`);
    expect(getReadExpression(`LIB.V`, variable({ dataType: `DISTINCT` }))).toBe(`LIB.V`);
  });

  test(`Constants`, () => {
    expect(toLiteral(variable(), null)).toBe(`NULL`);
    expect(toLiteral(variable(), `it's `)).toBe(`'it''s '`);
    expect(toLiteral(variable({ dataType: `CHARACTER` }), `A   `)).toBe(`'A'`);
    expect(toLiteral(variable({ dataType: `DECIMAL` }), `12345678901234567890.12`)).toBe(`12345678901234567890.12`);
    expect(toLiteral(variable({ dataType: `DATE` }), `2026-12-31`)).toBe(`'2026-12-31'`);
    expect(toLiteral(variable({ dataType: `VARBINARY` }), `00FF`)).toBe(`BX'00FF'`);
    expect(toLiteral(variable({ dataType: `DISTINCT` }), `1`)).toBeUndefined();
  });

  test(`Check of text`, () => {
    const char3 = variable({ dataType: `CHARACTER`, length: 3 });
    for (const value of [`'001'`, `'001  '`, `'a''b'`, `''`, `NULL`, `LIB.F('long text')`, `'ab' CONCAT 'cd'`]) {
      expect(checkValue(char3, value), value).toBeUndefined();
    }
    expect(checkValue(char3, `'0001'`)).toEqual({ message: `Too long: 4 characters, maximum 3`, invalid: true });
    expect(checkValue(char3, `001`)?.invalid).toBe(false);
  });

  test(`Check of numbers`, () => {
    const decimal = variable({ dataType: `DECIMAL`, length: 5, scale: 2 });
    expect(checkValue(decimal, `-999.99`)).toBeUndefined();
    expect(checkValue(decimal, `0001.500`)).toBeUndefined();
    expect(checkValue(decimal, `1000`)?.invalid).toBe(true);
    expect(checkValue(decimal, `1.234`)?.invalid).toBe(false);

    const smallint = variable({ dataType: `SMALLINT`, length: 2 });
    expect(checkValue(smallint, `-32768`)).toBeUndefined();
    expect(checkValue(smallint, `32768`)?.invalid).toBe(true);
    expect(checkValue(smallint, `1.5`)?.invalid).toBe(false);
  });

  test(`Check of binary values`, () => {
    const binary = variable({ dataType: `BINARY`, length: 2 });
    expect(checkValue(binary, `BX'00FF'`)).toBeUndefined();
    expect(checkValue(binary, `BX'00F'`)?.invalid).toBe(true);
    expect(checkValue(binary, `BX'00FF00'`)?.invalid).toBe(true);
  });

  test(`Statement`, () => {
    expect(getSetStatement(`LIB.V`, `'A'`)).toBe(`SET LIB.V = 'A'`);
  });
});
