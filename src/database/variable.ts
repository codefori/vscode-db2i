export interface VariableDetails {
  /** As in the catalog, for example VARCHAR or DISTINCT */
  dataType: string;
  /** Length, or precision for DECIMAL and NUMERIC */
  length: number;
  scale?: number;
  timestampPrecision?: number;
  /** Qualified name, only for distinct types */
  distinctType?: string;
  /** Expression evaluated the first time a job refers to the variable. Not set if the variable starts as null. */
  defaultExpression?: string;
  readOnly: boolean;
}

type TypeFamily = `text` | `number` | `boolean` | `datetime` | `timestamp` | `binary` | `other`;

const FAMILIES: { [dataType: string]: TypeFamily } = {
  "CHAR": `text`,
  "CHARACTER": `text`,
  "VARCHAR": `text`,
  "CHARACTER VARYING": `text`,
  "CLOB": `text`,
  "GRAPHIC": `text`,
  "VARGRAPHIC": `text`,
  "DBCLOB": `text`,
  "SMALLINT": `number`,
  "INTEGER": `number`,
  "BIGINT": `number`,
  "DECIMAL": `number`,
  "NUMERIC": `number`,
  "FLOAT": `number`,
  "DECFLOAT": `number`,
  "BOOLEAN": `boolean`,
  "DATE": `datetime`,
  "TIME": `datetime`,
  "TIMESTAMP": `timestamp`,
  "BINARY": `binary`,
  "VARBINARY": `binary`,
  "BLOB": `binary`,
};

function getFamily(variable: VariableDetails): TypeFamily {
  return FAMILIES[variable.dataType.toUpperCase()] ?? `other`;
}

export function describeType(variable: VariableDetails): string {
  if (variable.distinctType) return variable.distinctType;

  const type = variable.dataType.toUpperCase();
  switch (type) {
    case `DECIMAL`:
    case `NUMERIC`:
      return `${type}(${variable.length}, ${variable.scale ?? 0})`;
    // The length of these is in bytes
    case `FLOAT`:
      return variable.length === 4 ? `REAL` : `DOUBLE`;
    case `DECFLOAT`:
      return `DECFLOAT(${variable.length === 8 ? 16 : 34})`;
    case `TIMESTAMP`:
      return variable.timestampPrecision === undefined ? type : `TIMESTAMP(${variable.timestampPrecision})`;
  }

  return [`text`, `binary`].includes(getFamily(variable)) ? `${type}(${variable.length})` : type;
}

/**
 * Whether evaluating the default cannot run a function or a query, or give another result later.
 * Reading a variable for the first time in a job evaluates its default.
 */
export function hasConstantDefault(variable: VariableDetails): boolean {
  const expression = variable.defaultExpression?.trim();
  if (!expression) return true;

  return /^(NULL|TRUE|FALSE)$/i.test(expression)
    || /^[+-]?\s*(\d+\.?\d*|\.\d+)(E[+-]?\d+)?$/i.test(expression)
    || /^((X|G|N|GX|UX|BX)|(DATE|TIME|TIMESTAMP)\s*)?'([^']|'')*'$/i.test(expression);
}

/** Expression that reads the value as text, so that long numbers keep all of their digits */
export function getReadExpression(qualifiedName: string, variable: VariableDetails): string {
  switch (getFamily(variable)) {
    case `text`:
      return `cast(${qualifiedName} as varchar(32000))`;
    case `binary`:
      return `hex(cast(${qualifiedName} as varbinary(1000)))`;
    case `datetime`:
      // Regardless of the date format of the job, which might not have the century
      return `char(${qualifiedName}, ISO)`;
    case `number`:
    case `boolean`:
    case `timestamp`:
      return `varchar(${qualifiedName})`;
    default:
      return qualifiedName;
  }
}

/** @returns the constant for a value that was read with `getReadExpression`, or undefined if the type has none */
export function toLiteral(variable: VariableDetails, value: string | null): string | undefined {
  if (value === null) return `NULL`;

  switch (getFamily(variable)) {
    case `text`:
      // Fixed-length values are padded with blanks
      return `'${(/^(CHAR|CHARACTER|GRAPHIC)$/i.test(variable.dataType) ? value.trimEnd() : value).replace(/'/g, `''`)}'`;
    case `datetime`:
    case `timestamp`:
      return `'${value}'`;
    case `binary`:
      return `BX'${value}'`;
    case `number`:
    case `boolean`:
      return value.trim();
    default:
      return undefined;
  }
}

export interface ValueProblem {
  message: string;
  /** Whether the value cannot be assigned. Otherwise it can, but it would not be the same. */
  invalid: boolean;
}

const INTEGER_BITS: { [dataType: string]: number } = { "SMALLINT": 16, "INTEGER": 32, "BIGINT": 64 };

/** Only constants are checked: the result of any other expression is not known until it runs */
export function checkValue(variable: VariableDetails, expression: string): ValueProblem | undefined {
  const value = expression.trim();
  const type = describeType(variable);
  const invalid = (message: string) => ({ message, invalid: true });

  const text = /^'((?:[^']|'')*)'$/.exec(value)?.[1].replace(/''/g, `'`);
  const number = /^[+-]?(\d*)(?:\.(\d*))?$/.exec(value);
  const isNumber = number !== null && /\d/.test(value);

  switch (getFamily(variable)) {
    case `text`:
      if (text !== undefined) {
        // Blanks at the end can be cut. The length is in bytes for some types, so a shorter text might still not fit.
        const length = text.replace(/ +$/, ``).length;
        return length > variable.length ? invalid(`Too long: ${length} characters, maximum ${variable.length}`) : undefined;
      }
      return isNumber ? { message: `Without quotes this is a number, so leading zeros are lost`, invalid: false } : undefined;

    case `binary`: {
      const hex = /^BX'([0-9A-F]*)'$/i.exec(value)?.[1];
      if (hex === undefined) return undefined;
      if (hex.length % 2) return invalid(`Each byte needs two digits`);
      return hex.length / 2 > variable.length ? invalid(`Too long: ${hex.length / 2} bytes, maximum ${variable.length}`) : undefined;
    }

    case `number`: {
      if (!isNumber) return undefined;
      const dataType = variable.dataType.toUpperCase();
      const whole = number[1].replace(/^0+/, ``);
      const decimals = (number[2] ?? ``).replace(/0+$/, ``);
      let scale = 0;

      if (dataType in INTEGER_BITS) {
        // Not with **, which the build turns into Math.pow, and that fails with a BigInt
        const limit = BigInt(1) << BigInt(INTEGER_BITS[dataType] - 1);
        const magnitude = BigInt(whole || `0`);
        if (value.startsWith(`-`) ? magnitude > limit : magnitude >= limit) {
          return invalid(`Out of range for ${type}: from -${limit} to ${limit - BigInt(1)}`);
        }
      } else if (dataType === `DECIMAL` || dataType === `NUMERIC`) {
        scale = variable.scale ?? 0;
        const room = variable.length - scale;
        if (whole.length > room) {
          return invalid(`Too large: ${whole.length} digits before the decimal point, maximum ${room}`);
        }
      } else {
        return undefined;
      }

      return decimals.length > scale
        ? { message: `${type} keeps ${scale || `no`} decimals: the others are cut`, invalid: false }
        : undefined;
    }
  }
}

export function getSetStatement(qualifiedName: string, expression: string): string {
  return `SET ${qualifiedName} = ${expression}`;
}
