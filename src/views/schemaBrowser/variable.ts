import * as vscode from "vscode";
import { JobManager } from "../../config";
import { JobInfo } from "../../connection/manager";
import Schemas from "../../database/schemas";
import Statement from "../../database/statement";
import { checkValue, describeType, getReadExpression, getSetStatement, hasConstantDefault, toLiteral, VariableDetails } from "../../database/variable";
import { openStatement } from "./sequence";

export interface VariableTarget {
  schema: string;
  name: string;
}

const MAX_TOOLTIP_TEXT = 200;
/** Longer values are not suggested in the input box */
const MAX_SUGGESTION = 500;

/** Variables that were given a value from here, by job. Reading them does not evaluate their default. */
const assigned = new WeakMap<JobInfo[`job`], Set<string>>();

function qualifiedVariable(target: VariableTarget): string {
  return `${Statement.delimName(target.schema)}.${Statement.delimName(target.name)}`;
}

function shorten(text: string): string {
  return text.length > MAX_TOOLTIP_TEXT ? `${text.substring(0, MAX_TOOLTIP_TEXT)}...` : text;
}

function describeJob({ name, job }: JobInfo): string {
  return job.id && job.id !== name ? `${name} (${job.id})` : name;
}

/** Each job has its own values, so the statement has to run in the given one even if the selection changes meanwhile */
async function runInJob<T>({ job }: JobInfo, sql: string): Promise<T[]> {
  const query = job.query<T>(sql);
  try {
    return (await query.execute()).data;
  } finally {
    query.close().catch(() => { });
  }
}

/** Reading the variable for the first time evaluates its default, which could run a function or a query */
function canRead(jobInfo: JobInfo, target: VariableTarget, details: VariableDetails): boolean {
  return hasConstantDefault(details) || assigned.get(jobInfo.job)?.has(qualifiedVariable(target)) === true;
}

async function readValue(jobInfo: JobInfo, target: VariableTarget, details: VariableDetails): Promise<string | null> {
  const [row] = await runInJob<{ VAR_VALUE: unknown }>(
    jobInfo,
    `select ${getReadExpression(qualifiedVariable(target), details)} as VAR_VALUE from SYSIBM.SYSDUMMY1`
  );
  const value = row?.VAR_VALUE;
  return value === null || value === undefined ? null : String(value);
}

export async function getVariableTooltip(target: VariableTarget): Promise<string | undefined> {
  const jobInfo = JobManager.getSelection();
  if (!jobInfo) return undefined;

  const details = await Schemas.getVariableDetails(target.schema, target.name);
  if (!details) return undefined;

  let value: string;
  if (canRead(jobInfo, target, details)) {
    try {
      const current = await readValue(jobInfo, target, details);
      value = shorten(toLiteral(details, current) ?? current ?? `NULL`);
    } catch (e: any) {
      // For example there is no authority to read it. The rest of the tooltip is still useful.
      value = `not available, ${e.message}`;
    }
  } else {
    value = `not read, as it could evaluate the default`;
  }

  return [
    Statement.prettyName(target.name),
    `Type: ${describeType(details)}${details.readOnly ? `, read-only` : ``}`,
    `Default: ${shorten(details.defaultExpression ?? `NULL`)}`,
    `Value: ${value}`,
    `Job: ${describeJob(jobInfo)}`
  ].join(`\n`);
}

async function getModifiableDetails(target: VariableTarget): Promise<VariableDetails> {
  const details = await Schemas.getVariableDetails(target.schema, target.name);
  if (!details) {
    throw new Error(`Variable ${qualifiedVariable(target)} not found.`);
  }
  if (details.readOnly) {
    throw new Error(`Variable ${qualifiedVariable(target)} is read-only: its value is maintained by the system.`);
  }
  return details;
}

/** @returns the current value as a constant, or undefined if it should not be read or is not suitable for editing */
async function suggestValue(jobInfo: JobInfo, target: VariableTarget, details: VariableDetails): Promise<string | undefined> {
  if (!canRead(jobInfo, target, details)) return undefined;

  try {
    const literal = toLiteral(details, await readValue(jobInfo, target, details));
    // An input box has a single line, so line breaks would be lost
    return literal && literal.length <= MAX_SUGGESTION && !/[\r\n]/.test(literal) ? literal : undefined;
  } catch (e) {
    // The authority to write does not include the one to read
    return undefined;
  }
}

async function getSelectedJob(): Promise<JobInfo> {
  // Offers to start a job if there is none
  await JobManager.getSelectedJob();
  return JobManager.getSelection()!;
}

/** @returns whether the value was changed */
export async function changeVariableValue(target: VariableTarget): Promise<boolean> {
  const variable = qualifiedVariable(target);

  try {
    const jobInfo = await getSelectedJob();
    const details = await getModifiableDetails(target);

    const input = await vscode.window.showInputBox({
      title: `Change value of ${variable} in ${describeJob(jobInfo)}`,
      prompt: `${describeType(details)}. Enter a constant, with quotes around text and dates, an SQL expression or NULL. Only this job is affected.`,
      placeHolder: details.defaultExpression ? `Default: ${shorten(details.defaultExpression)}` : undefined,
      value: await suggestValue(jobInfo, target, details),
      ignoreFocusOut: true,
      validateInput: value => {
        if (!value.trim()) return `Enter a value, or NULL`;

        const problem = checkValue(details, value);
        return problem && {
          message: problem.message,
          // Only errors prevent the value from being accepted
          severity: problem.invalid ? vscode.InputBoxValidationSeverity.Error : vscode.InputBoxValidationSeverity.Warning
        };
      }
    });
    if (input === undefined) return false;

    await runInJob(jobInfo, getSetStatement(variable, input.trim()));

    const names = assigned.get(jobInfo.job) ?? new Set<string>();
    assigned.set(jobInfo.job, names.add(variable));

    vscode.window.showInformationMessage(`Value of ${variable} changed, only for job ${describeJob(jobInfo)}.`);
    return true;
  } catch (e: any) {
    vscode.window.showErrorMessage(e.message);
    return false;
  }
}

/** Opens a new SQL editor with the statement. It is not executed. */
export async function showGetVariableStatement(target: VariableTarget): Promise<void> {
  await openStatement(`VALUES ${qualifiedVariable(target)}`);
}

/** Opens a new SQL editor with the statement. It is not executed. */
export async function showSetVariableStatement(target: VariableTarget): Promise<void> {
  try {
    const jobInfo = await getSelectedJob();
    const details = await getModifiableDetails(target);
    await openStatement(getSetStatement(qualifiedVariable(target), await suggestValue(jobInfo, target, details) ?? `NULL`));
  } catch (e: any) {
    vscode.window.showErrorMessage(e.message);
  }
}
