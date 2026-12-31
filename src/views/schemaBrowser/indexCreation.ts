import * as vscode from "vscode";
import { JobManager } from "../../config";
import Statement from "../../database/statement";
import { showSubmittedMessage, submitStatement } from "./submitJob";

/** Index creation shared by the MTI and Index Advisor lists */

export interface IndexTarget {
  schema: string;
  table: string;
}

export function qualifiedTable(target: IndexTarget): string {
  return `${Statement.delimName(target.schema)}.${Statement.delimName(target.table)}`;
}

const MAX_NAME_LENGTH = 128;

/** Every candidate ends with `_<tag>xxxxx` whit zero padded five digit number */
function candidateName(prefix: string, tag: string, suffix: number): string {
  return `${prefix}_${tag}${String(suffix).padStart(5, `0`)}`;
}

/** Can be slow, so callers show progress */
export async function suggestIndexName(target: IndexTarget, tag: string): Promise<string> {
  // Truncated so that the suffix fits, since a longer name is not a valid SQL name
  const suffixLength = candidateName(``, tag, 0).length;
  const prefix = Statement.noQuotes(target.table).slice(0, MAX_NAME_LENGTH - suffixLength);
  let taken: string[] = [];

  try {
    const existing = await JobManager.runSQL<{ INDEX_NAME: string }>(
      `select INDEX_NAME from QSYS2.SYSINDEXES where INDEX_SCHEMA = ? and INDEX_NAME like ?`,
      { parameters: [target.schema, `${prefix}%`] }
    );
    taken = existing.map(row => row.INDEX_NAME);
  } catch (e) {
    // Only a suggestion, so fall back to the first candidate
  }

  let suffix = 1;
  while (taken.includes(candidateName(prefix, tag, suffix))) {
    suffix += 1;
  }

  // Delimited when needed, so createIndex doesn't fold it to a different (possibly taken) name
  const name = candidateName(prefix, tag, suffix);
  return Statement.delimName(name, true) === name ? name : `"${name}"`;
}

/** Creating an index over a large table can run for a long time, so by default it is submitted */
const SUBMITTED_JOB_NAME = `C4ICRTIDX`;

function buildScript(statement: string, afterCreate?: AfterIndexCreation): string {
  // In a compound statement, a failed CREATE INDEX stops it before afterCreate runs
  return afterCreate ? `BEGIN ${statement}; ${afterCreate.statement}; END` : statement;
}

/** Runs once the index exists, never if its creation failed */
export interface AfterIndexCreation {
  statement: string;
  description: string;
}

export interface IndexCreation {
  target: IndexTarget;
  nameTag: string;
  buildStatement: (indexName: string) => string;
  warning?: string;
  afterCreate?: AfterIndexCreation;
}

const SUBMIT = `Submit Job`;
const RUN_IN_CURRENT_JOB = `Run in Current Job`;

/** @returns whether the index was created or submitted */
export async function createIndex(creation: IndexCreation): Promise<boolean> {
  const table = qualifiedTable(creation.target);
  const suggestedName = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Suggesting a name for an index over ${table}...` },
    () => suggestIndexName(creation.target, creation.nameTag)
  );
  const indexName = await vscode.window.showInputBox({
    title: `Create index on ${table}`,
    prompt: `Name for the new index`,
    value: suggestedName,
    validateInput: (value) => {
      const name = value.trim();
      if (name.length === 0) return `Index name cannot be blank`;
      if (Statement.noQuotes(name).length > MAX_NAME_LENGTH) return `Index name cannot be longer than ${MAX_NAME_LENGTH} characters`;
      return undefined;
    }
  });

  if (!indexName) return false;

  const name = indexName.trim();
  const statement = creation.buildStatement(name);
  const howToRun = `${SUBMIT} runs it in batch job ${SUBMITTED_JOB_NAME}. ${RUN_IN_CURRENT_JOB} runs it in the SQL job, which is busy until the index is built.`;
  const choice = await vscode.window.showWarningMessage(
    `Create an index over ${table}?`,
    { modal: true, detail: [creation.warning, statement, creation.afterCreate?.description, howToRun].filter(part => part).join(`\n\n`) },
    SUBMIT,
    RUN_IN_CURRENT_JOB
  );

  switch (choice) {
    case SUBMIT: return submitIndexCreation(statement, name, table, creation.afterCreate);
    case RUN_IN_CURRENT_JOB: return runIndexCreation(statement, name, table, creation.afterCreate);
    default: return false;
  }
}

async function submitIndexCreation(statement: string, name: string, table: string, afterCreate?: AfterIndexCreation): Promise<boolean> {
  let jobName: string | undefined;

  try {
    jobName = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Submitting job to create index ${name}...` },
      () => submitStatement(buildScript(statement, afterCreate), SUBMITTED_JOB_NAME)
    );
  } catch (e: any) {
    vscode.window.showErrorMessage(`Failed to submit index creation job: ${e.message}`);
    return false;
  }

  vscode.commands.executeCommand(`vscode-db2i.queryHistory.prepend`, statement);

  showSubmittedMessage(`Job ${jobName ?? SUBMITTED_JOB_NAME} submitted to create index ${name} over ${table}. The index only appears once that job has ended.`, jobName);
  return true;
}

async function runIndexCreation(statement: string, name: string, table: string, afterCreate?: AfterIndexCreation): Promise<boolean> {
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Creating index ${name} over ${table}...` },
      () => JobManager.runSQL(statement)
    );
  } catch (e: any) {
    vscode.window.showErrorMessage(e.message);
    return false;
  }

  vscode.commands.executeCommand(`vscode-db2i.queryHistory.prepend`, statement);
  vscode.window.showInformationMessage(`Index ${name} created over ${table}.`);

  if (afterCreate) {
    try {
      await JobManager.runSQL(afterCreate.statement);
    } catch (e: any) {
      vscode.window.showWarningMessage(`Index ${name} was created, but the statement run after it failed: ${e.message}`);
    }
  }

  return true;
}

export async function showCreateIndexStatement(creation: IndexCreation): Promise<void> {
  const indexName = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Generating the statement to create an index over ${qualifiedTable(creation.target)}...` },
    () => suggestIndexName(creation.target, creation.nameTag)
  );
  const statement = `${creation.buildStatement(indexName)};`;
  const afterCreate = creation.afterCreate
    ? `\n\n-- ${creation.afterCreate.description}\n${creation.afterCreate.statement};`
    : ``;
  const content = (creation.warning ? `-- ${creation.warning}\n${statement}` : statement) + afterCreate;
  const textDoc = await vscode.workspace.openTextDocument({ language: `sql`, content });
  await vscode.window.showTextDocument(textDoc);
}

/** Always in KB, so sizes stay comparable across rows */
export function formatKilobytes(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/** Column names kept as-is (as opposed to title-cased) when turned into a header title */
const ACRONYMS = new Set([`MTI`, `SQL`, `ID`, `NLSS`, `SQLCODE`, `SQLSTATE`, `RDB`]);

/** e.g. `TABLE_PARTITION` -> `Table Partition`, `MTI_SIZE` -> `MTI Size` */
export function prettyColumnTitle(column: string): string {
  return column.split(`_`)
    .map(word => ACRONYMS.has(word) ? word : word.charAt(0) + word.slice(1).toLowerCase())
    .join(` `);
}

/** Renders like `TO_CHAR(column, 'yyyy-mm-dd HH24:mi')`; falls back to the raw value if it isn't parseable */
export function formatTimestamp(raw: string): string {
  // Db2 renders TIMESTAMP as `yyyy-mm-dd-HH.mm.ss.ffffff` or `yyyy-mm-dd HH:mm:ss.ffffff`.
  // The raw value carries no time zone of its own, so it is reformatted as text: going through Date would shift it
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})[-T ](\d{2})[.:](\d{2})/);
  return match ? `${match[1]} ${match[2]}:${match[3]}` : raw;
}

const NUMERIC_TYPES = new Set([`SMALLINT`, `INTEGER`, `BIGINT`, `DECIMAL`, `NUMERIC`, `REAL`, `FLOAT`, `DOUBLE`, `DECFLOAT`]);

export function isNumericType(type: string): boolean {
  return NUMERIC_TYPES.has(type.toUpperCase());
}
