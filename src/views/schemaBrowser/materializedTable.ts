import * as vscode from "vscode";
import { JobManager } from "../../config";
import Statement from "../../database/statement";
import { formatTimestamp, IndexTarget, qualifiedTable } from "./indexCreation";
import { showSubmittedMessage, submitStatement } from "./submitJob";

const SUBMITTED_JOB_NAME = `C4IRFRMQT`;
const SUBMIT = `Submit Job`;

function refreshStatement(target: IndexTarget): string {
  return `REFRESH TABLE ${qualifiedTable(target)}`;
}

export async function getMaterializedTableTooltip(target: IndexTarget): Promise<string | undefined> {
  const [row] = await JobManager.runSQL<{ REFRESHED: string | null }>(
    `select varchar(REFRESH_TIME) as REFRESHED from QSYS2.SYSTABLES where TABLE_SCHEMA = ? and TABLE_NAME = ?`,
    { parameters: [target.schema, target.table] }
  );
  if (!row) return undefined;

  return [
    Statement.prettyName(target.table),
    `Materialized query table`,
    row.REFRESHED ? `Last refresh: ${formatTimestamp(row.REFRESHED)}` : `Never refreshed`
  ].join(`\n`);
}

/** Submitted, since the query of the table is run again in full */
export async function refreshMaterializedTable(target: IndexTarget): Promise<void> {
  const table = qualifiedTable(target);
  const statement = refreshStatement(target);

  const choice = await vscode.window.showWarningMessage(
    `Refresh materialized query table ${table}?`,
    { modal: true, detail: `All of its rows are replaced with the current result of its query.\n\n${statement}\n\nIt runs in batch job ${SUBMITTED_JOB_NAME}.` },
    SUBMIT
  );
  if (choice !== SUBMIT) return;

  try {
    const jobName = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Submitting job to refresh ${table}...` },
      () => submitStatement(statement, SUBMITTED_JOB_NAME)
    );

    vscode.commands.executeCommand(`vscode-db2i.queryHistory.prepend`, statement);
    showSubmittedMessage(`Job ${jobName ?? SUBMITTED_JOB_NAME} submitted to refresh ${table}. The data is only up to date once that job has ended.`, jobName);
  } catch (e: any) {
    vscode.window.showErrorMessage(`Failed to submit the job to refresh ${table}: ${e.message}`);
  }
}

/** Opens a new SQL editor with the statement. It is not executed. */
export async function showRefreshStatement(target: IndexTarget): Promise<void> {
  const textDoc = await vscode.workspace.openTextDocument({ language: `sql`, content: `${refreshStatement(target)};` });
  await vscode.window.showTextDocument(textDoc);
}
