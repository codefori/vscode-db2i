export interface ConstraintDetails {
  name: string;
  /** System names of the table the constraint is defined on, as needed by CL commands */
  systemTableSchema: string;
  systemTableName: string;
  /** Whether it is enabled, but there are rows which might not respect it */
  checkPending: boolean;
}

/**
 * There is no SQL statement to enable or disable a constraint, only this command.
 * It works for foreign keys and check constraints. When enabling, the existing rows are verified.
 */
export function getConstraintStateCommand(constraint: ConstraintDetails, enabled: boolean): string {
  // Between apostrophes, or a name with lowercase letters would be folded to uppercase
  const name = `'${constraint.name.replace(/'/g, `''`)}'`;
  return `CHGPFCST FILE(${constraint.systemTableSchema}/${constraint.systemTableName}) CST(${name}) STATE(${enabled ? `*ENABLED` : `*DISABLED`})`;
}

/** The command, in a form that can be run as SQL */
export function getConstraintStateStatement(constraint: ConstraintDetails, enabled: boolean): string {
  return `CALL QSYS2.QCMDEXC('${getConstraintStateCommand(constraint, enabled).replace(/'/g, `''`)}')`;
}
