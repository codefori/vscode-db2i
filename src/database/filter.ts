export const SQL_ESCAPE_CHAR = `\\`;

export type BasicColumnType = string | number;
export interface PartStatementInfo { clause: string, parameters: BasicColumnType[] };

/**
 * Case-insensitive. The name has to match exactly, unless the filter has `*` wildcards, which can be anywhere.
 */
export function getFilterClause(againstColumn: string, filter?: string, noAnd?: boolean): PartStatementInfo {
  if (!filter) {
    return { clause: ``, parameters: [] };
  }

  const column = `${noAnd ? '' : 'AND'} UPPER(${againstColumn})`;
  const value = filter.toUpperCase();

  // The cast allows for values that are longer than the column, which has 10 characters for some object types
  const marker = `CAST(? AS VARCHAR(512))`;

  if (!value.includes(`*`)) {
    return { clause: `${column} = ${marker}`, parameters: [value] };
  }

  // Only * is a wildcard. Underscores in particular are common in names.
  const pattern = value
    .replace(/[\\%_]/g, char => `${SQL_ESCAPE_CHAR}${char}`)
    .replace(/\*+/g, `%`);

  return { clause: `${column} LIKE ${marker} ESCAPE '${SQL_ESCAPE_CHAR}'`, parameters: [pattern] };
}
