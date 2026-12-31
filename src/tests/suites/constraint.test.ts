import { describe, expect, test } from 'vitest';
import { ConstraintDetails, getConstraintStateCommand, getConstraintStateStatement } from '../../database/constraint';

const constraint = (name: string): ConstraintDetails => ({
  name, systemTableSchema: `MYLIB`, systemTableName: `ORDER00001`, checkPending: false
});

describe(`Constraint state`, () => {
  test(`Command`, () => {
    expect(getConstraintStateCommand(constraint(`ORDERS_FK`), false)).toBe(`CHGPFCST FILE(MYLIB/ORDER00001) CST('ORDERS_FK') STATE(*DISABLED)`);
    expect(getConstraintStateCommand(constraint(`ORDERS_FK`), true)).toBe(`CHGPFCST FILE(MYLIB/ORDER00001) CST('ORDERS_FK') STATE(*ENABLED)`);
    expect(getConstraintStateCommand(constraint(`It's valid`), true)).toBe(`CHGPFCST FILE(MYLIB/ORDER00001) CST('It''s valid') STATE(*ENABLED)`);
  });

  test(`Statement`, () => {
    expect(getConstraintStateStatement(constraint(`ORDERS_FK`), false)).toBe(`CALL QSYS2.QCMDEXC('CHGPFCST FILE(MYLIB/ORDER00001) CST(''ORDERS_FK'') STATE(*DISABLED)')`);
  });
});
