import * as vscode from "vscode";
import { getInstance } from "../../base";
import { JobManager } from "../../config";
import Schemas from "../../database/schemas";
import { describeCurrentValue, describeNextValue, getCacheStatement, getNextUnreservedValue, getRestartStatement, getValueAfter, isAscending, SequenceDetails } from "../../database/sequence";
import Statement from "../../database/statement";
import Table from "../../database/table";

export interface SequenceTarget {
  schema: string;
  name: string;
}

function qualifiedSequence(target: SequenceTarget): string {
  return `${Statement.delimName(target.schema)}.${Statement.delimName(target.name)}`;
}

export async function getSequenceTooltip(target: SequenceTarget): Promise<string | undefined> {
  const details = await Schemas.getSequenceDetails(target.schema, target.name);
  if (!details) return undefined;

  return [
    Statement.prettyName(target.name),
    `Current value: ${describeCurrentValue(details)}`,
    `Next value: ${describeNextValue(details)}`,
    `Increment: ${details.increment}`,
    `Range: ${details.minimum} to ${details.maximum}${details.cycle ? `, then starts over` : ``}`,
    `Cache: ${details.cache > 1 ? `${details.cache} values` : `none`}`,
  ].join(`\n`);
}

async function getDetails(target: SequenceTarget): Promise<SequenceDetails> {
  const details = await Schemas.getSequenceDetails(target.schema, target.name);
  if (!details) {
    throw new Error(`Sequence ${qualifiedSequence(target)} not found.`);
  }
  return details;
}

/** The value the sequence would go on with, or where it starts if there are none left */
async function suggestValue(target: SequenceTarget): Promise<string> {
  const details = await getDetails(target);
  return getNextUnreservedValue(details) ?? details.start;
}

/** @returns whether the statement was run */
async function confirmAndRun(question: string, detail: string, statement: string, button: string): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(question, { modal: true, detail: `${detail}\n\n${statement}` }, button);
  if (choice !== button) return false;

  await getInstance().getContent().runSQL(statement);
  return true;
}

/** @returns whether the value was changed */
export async function changeNextValue(target: SequenceTarget): Promise<boolean> {
  const sequence = qualifiedSequence(target);

  try {
    const input = await vscode.window.showInputBox({
      title: `Change next value of ${sequence}`,
      prompt: `Value the sequence restarts with`,
      value: await suggestValue(target),
      validateInput: value => /^[+-]?\d+$/.test(value.trim()) ? undefined : `Enter a whole number`
    });
    if (input === undefined) return false;

    const value = input.trim();
    const changed = await confirmAndRun(
      `Restart ${sequence} with ${value}?`,
      `Values that were already used can be generated again, which might cause duplicate keys. Cached values are discarded.`,
      getRestartStatement(sequence, value),
      `Change Value`
    );
    if (changed) {
      vscode.window.showInformationMessage(`${sequence} restarts with ${value}.`);
    }
    return changed;
  } catch (e: any) {
    vscode.window.showErrorMessage(e.message);
    return false;
  }
}

async function pickTable(target: SequenceTarget): Promise<string | undefined> {
  // Not awaited, so the list opens right away and shows that it is loading
  const tables = Schemas.getObjects(target.schema, [`tables`], { sort: true }).then(tables => tables.map(table => ({
    label: Statement.prettyName(table.name),
    description: table.text,
    name: table.name
  })));

  const picked = await vscode.window.showQuickPick(
    tables,
    { title: `Align ${qualifiedSequence(target)} (1/2)`, placeHolder: `Table that uses the values of the sequence`, matchOnDescription: true }
  );
  return picked?.name;
}

async function pickColumn(target: SequenceTarget, table: string): Promise<string | undefined> {
  const columns = (await Table.getItems(target.schema, table))
    // A column which is in more than one key is returned once for each of them
    .filter((column, index, all) => all.findIndex(other => other.COLUMN_NAME === column.COLUMN_NAME) === index)
    .filter(column => [`SMALLINT`, `INTEGER`, `BIGINT`].includes(column.DATA_TYPE)
      || ([`DECIMAL`, `NUMERIC`].includes(column.DATA_TYPE) && !column.NUMERIC_SCALE));

  if (columns.length === 0) {
    throw new Error(`${table} has no columns with whole numbers.`);
  }

  const picked = await vscode.window.showQuickPick(
    columns.map(column => ({
      label: Statement.prettyName(column.COLUMN_NAME),
      description: [column.DATA_TYPE, column.CONSTRAINT_NAME ? `key` : ``, column.COLUMN_TEXT].filter(Boolean).join(`, `),
      name: column.COLUMN_NAME
    })),
    { title: `Align ${qualifiedSequence(target)} (2/2)`, placeHolder: `Column of ${table} with the values of the sequence`, matchOnDescription: true }
  );
  return picked?.name;
}

/**
 * Makes the sequence go on after the values already in a column, for example once data has been loaded into the table
 * @returns whether the value was changed
 */
export async function alignToColumn(target: SequenceTarget): Promise<boolean> {
  const sequence = qualifiedSequence(target);

  try {
    const table = await pickTable(target);
    if (!table) return false;
    const column = await pickColumn(target, table);
    if (!column) return false;

    const { details, lastUsed } = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Reading the values of ${column} in ${table}...` },
      async () => {
        const details = await getDetails(target);
        const [row] = await JobManager.runSQL<{ LAST_USED: string | null }>(
          `select varchar(${isAscending(details) ? `max` : `min`}(${Statement.delimName(column)})) as LAST_USED from ${Statement.delimName(target.schema)}.${Statement.delimName(table)}`
        );
        return { details, lastUsed: row?.LAST_USED ?? undefined };
      }
    );

    const value = getValueAfter(details, lastUsed);
    if (value === undefined) {
      throw new Error(`${column} already has ${lastUsed}, and ${sequence} has no values after it.`);
    }

    const extreme = isAscending(details) ? `highest` : `lowest`;
    const changed = await confirmAndRun(
      `Restart ${sequence} with ${value}?`,
      [
        lastUsed === undefined ? `${table} has no values in ${column}, so the sequence starts over.` : `The ${extreme} value of ${column} in ${table} is ${lastUsed}.`,
        `Next value of the sequence at the moment: ${describeNextValue(details)}.`,
        `Rows being added by other jobs are not considered. Cached values are discarded.`
      ].join(`\n`),
      getRestartStatement(sequence, value),
      `Align`
    );
    if (changed) {
      vscode.window.showInformationMessage(`${sequence} restarts with ${value}.`);
    }
    return changed;
  } catch (e: any) {
    vscode.window.showErrorMessage(e.message);
    return false;
  }
}

/** @returns whether the cache was changed */
export async function changeCache(target: SequenceTarget): Promise<boolean> {
  const sequence = qualifiedSequence(target);

  try {
    const { cache } = await getDetails(target);
    const input = await vscode.window.showInputBox({
      title: `Change cache of ${sequence}`,
      prompt: `How many values to reserve at a time, or 0 for no cache. A larger cache is faster, but leaves larger gaps when its values are lost.`,
      value: String(cache),
      validateInput: value => /^\d+$/.test(value.trim()) && Number(value) !== 1 ? undefined : `Enter 0 for no cache, or a number from 2`
    });
    if (input === undefined || Number(input) === cache) return false;

    const changed = await confirmAndRun(
      `Change the cache of ${sequence}?`,
      `The values which are cached now are discarded, so there might be a gap.`,
      getCacheStatement(sequence, Number(input)),
      `Change Cache`
    );
    if (changed) {
      vscode.window.showInformationMessage(`Cache of ${sequence} changed.`);
    }
    return changed;
  } catch (e: any) {
    vscode.window.showErrorMessage(e.message);
    return false;
  }
}

/** Opens a new SQL editor with the statement. It is not executed. */
export async function openStatement(statement: string) {
  const textDoc = await vscode.workspace.openTextDocument({ language: `sql`, content: `${statement};` });
  await vscode.window.showTextDocument(textDoc);
}

/** Opens a new SQL editor with the statement. It is not executed. */
export async function showRestartStatement(target: SequenceTarget): Promise<void> {
  try {
    await openStatement(getRestartStatement(qualifiedSequence(target), await suggestValue(target)));
  } catch (e: any) {
    vscode.window.showErrorMessage(e.message);
  }
}

/** Opens a new SQL editor with the statement. It is not executed, as NEXT VALUE would use a value. */
export async function showValueStatement(target: SequenceTarget, which: `NEXT` | `PREVIOUS`): Promise<void> {
  await openStatement(`VALUES ${which} VALUE FOR ${qualifiedSequence(target)}`);
}
