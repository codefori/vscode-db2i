import * as vscode from "vscode";
import { JobManager } from "../../config";
import { ConstraintDetails, getConstraintStateCommand, getConstraintStateStatement } from "../../database/constraint";
import Schemas from "../../database/schemas";
import { openStatement } from "./sequence";

export interface ConstraintTarget {
  schema: string;
  name: string;
  basedOn: { schema: string, name: string };
}

async function getDetails(target: ConstraintTarget): Promise<ConstraintDetails> {
  const details = await Schemas.getConstraintDetails(target.schema, target.name);
  if (!details) {
    throw new Error(`Constraint ${target.schema}.${target.name} not found.`);
  }
  return details;
}

async function runCommand(command: string): Promise<void> {
  const result = await JobManager.runCL(command);
  if (!result.success) {
    // The messages before the last one tell the reason, for example that the table is in use
    const messages = (result.data ?? []).map(message => message.text).filter(Boolean);
    throw new Error(messages.length ? messages.join(` `) : result.error || `Command failed: ${command}`);
  }
}

/** @returns whether the command was run, even if it failed: the state might be different in any case */
export async function setConstraintEnabled(target: ConstraintTarget, enabled: boolean): Promise<boolean> {
  const table = `${target.basedOn.schema}.${target.basedOn.name}`;

  if (!enabled) {
    const choice = await vscode.window.showWarningMessage(
      `Disable constraint ${target.name}?`,
      { modal: true, detail: `Changes made to ${table} are not checked against it until it is enabled again.` },
      `Disable`
    );
    if (choice !== `Disable`) return false;
  }

  try {
    const checkPending = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: enabled ? `Enabling ${target.name} and verifying the rows of ${table}...` : `Disabling ${target.name}...`
      },
      async () => {
        await runCommand(getConstraintStateCommand(await getDetails(target), enabled));
        return enabled && (await getDetails(target)).checkPending;
      }
    );

    if (checkPending) {
      vscode.window.showWarningMessage(`${target.name} is enabled, but in check pending: some rows of ${table} do not respect it, and access to the table can be limited. Disable it, correct the rows and enable it again. Command DSPCPCST shows the rows.`);
    } else {
      vscode.window.showInformationMessage(`${target.name} ${enabled ? `enabled` : `disabled`}`);
    }
  } catch (e: any) {
    vscode.window.showErrorMessage(e.message);
  }
  return true;
}

/** Opens a new SQL editor with the statement to enable or disable the constraint. It is not executed. */
export async function showConstraintStateStatement(target: ConstraintTarget, enabled: boolean): Promise<void> {
  try {
    await openStatement(getConstraintStateStatement(await getDetails(target), enabled));
  } catch (e: any) {
    vscode.window.showErrorMessage(e.message);
  }
}
