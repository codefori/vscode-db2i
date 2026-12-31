import { describe, expect, test } from 'vitest';
import { getFilterClause } from '../../database/filter';

describe(`Schema filter clause`, () => {
  test(`No filter`, () => {
    expect(getFilterClause(`NAME`)).toEqual({ clause: ``, parameters: [] });
    expect(getFilterClause(`NAME`, ``)).toEqual({ clause: ``, parameters: [] });
  });

  test(`Without wildcards the name has to be exact`, () => {
    const { clause, parameters } = getFilterClause(`NAME`, `cmdb`);
    expect(clause).toBe(`AND UPPER(NAME) = CAST(? AS VARCHAR(512))`);
    expect(parameters).toEqual([`CMDB`]);
  });

  test(`Exact names are not escaped`, () => {
    expect(getFilterClause(`NAME`, `CMDB_ITEM`).parameters).toEqual([`CMDB_ITEM`]);
  });

  test(`Wildcards can be anywhere`, () => {
    const { clause, parameters } = getFilterClause(`NAME`, `cmdb*`);
    expect(clause).toBe(`AND UPPER(NAME) LIKE CAST(? AS VARCHAR(512)) ESCAPE '\\'`);
    expect(parameters).toEqual([`CMDB%`]);

    expect(getFilterClause(`NAME`, `*item`).parameters).toEqual([`%ITEM`]);
    expect(getFilterClause(`NAME`, `*db*`).parameters).toEqual([`%DB%`]);
  });

  test(`Characters that are special to LIKE are taken literally`, () => {
    expect(getFilterClause(`NAME`, `A_B%*`).parameters).toEqual([`A\\_B\\%%`]);
  });
});
