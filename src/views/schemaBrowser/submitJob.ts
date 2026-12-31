import { CLMessage } from "@ibm/mapepire-js";
import * as vscode from "vscode";
import { JobManager } from "../../config";

/** Runs long SQL statements in batch, instead of in the SQL job, where they would block the extension until they end */

function buildSubmitCommand(statement: string, submittedAs: string): string {
  const sql = statement.split(`\n`).map(line => line.trim()).join(` `).replace(/'/g, `''`);

  return `SBMJOB CMD(QSYS/RUNSQL SQL('${sql}') COMMIT(*NONE)) JOB(${submittedAs}) JOBQ(QSYS/QUSRNOMAX) LOG(4 0 *MSG)`;
}

/** e.g. `123456/QUSER/C4ICRTIDX`, as found in the text of message CPC1221 */
const QUALIFIED_JOB_NAME = /(\d{6}\/[\w$#@.]{1,10}\/[\w$#@.]{1,10})/;

/** Qualified name of the submitted job, from its CPC1221 message */
async function submittedJobName(output: CLMessage[], submittedAs: string): Promise<string | undefined> {
  const sbmJobMessage = output.find(m => m.id === "CPC1221" && m.text.includes(submittedAs));
  if (sbmJobMessage) {
    const jobName = sbmJobMessage.text.match(QUALIFIED_JOB_NAME)?.[1];
    if (jobName) {
      return jobName;
    }
  }

  // Otherwise, from the job log of the SQL job
  try {
    const rows = await JobManager.runSQL<{ MESSAGE_TEXT: string }>(
      `select MESSAGE_TEXT from table(QSYS2.JOBLOG_INFO('*')) where MESSAGE_ID = 'CPC1221' order by ORDINAL_POSITION desc fetch first 1 row only`
    );
    return rows[0]?.MESSAGE_TEXT?.match(QUALIFIED_JOB_NAME)?.[1];
  } catch (e) {
    return undefined;
  }
}

const IBMI_FS_EXTENSION = `halcyontechltd.vscode-ibmi-fs`;

/**
 * The job log view reads JOBLOG_INFO, which has nothing to show once the job has ended.
 * IBM i FS, when installed, can still work with an ended job.
 */
async function showSubmittedJobLog(jobName: string): Promise<void> {
  let hasJobLog = false;
  try {
    const rows = await JobManager.runSQL<{ MESSAGES: number }>(
      `select count(*) as MESSAGES from table(QSYS2.JOBLOG_INFO(?))`,
      { parameters: [jobName] }
    );
    hasJobLog = Number(rows[0]?.MESSAGES) > 0;
  } catch (e) {
  }

  if (hasJobLog) {
    await vscode.commands.executeCommand(`code-for-ibmi.showJobLog`, jobName);
  } else if (vscode.extensions.getExtension(IBMI_FS_EXTENSION)) {
    await vscode.commands.executeCommand(`vscode-ibmi-fs.wrkjob`, jobName);
  } else {
    vscode.window.showInformationMessage(`Job ${jobName} has already ended, so its job log can only be found in spooled file QPJOBLOG.`);
  }
}

/**
 * Throws if the job could not be submitted.
 * @param submittedAs Name for the job, up to 10 characters
 * @returns the qualified name of the job, if it could be found out
 */
export async function submitStatement(statement: string, submittedAs: string): Promise<string | undefined> {
  const result = await JobManager.runCL(buildSubmitCommand(statement, submittedAs));
  if (!result.success) {
    throw new Error(result.error);
  }

  return submittedJobName(result.data ?? [], submittedAs);
}

const VIEW_JOB_LOG = `View Job Log`;

/** Does not wait for the user, so the caller can refresh right away */
export function showSubmittedMessage(message: string, jobName?: string) {
  if (jobName) {
    vscode.window.showInformationMessage(message, VIEW_JOB_LOG).then(chosen => {
      if (chosen === VIEW_JOB_LOG) showSubmittedJobLog(jobName);
    });
  } else {
    vscode.window.showInformationMessage(message);
  }
}
