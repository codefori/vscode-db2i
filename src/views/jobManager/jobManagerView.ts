import { JDBCOptions } from "@ibm/mapepire-js/dist/src/types";
import * as vscode from "vscode";
import { ProgressLocation, TreeDataProvider, TreeItemCollapsibleState, Uri, commands, env, window } from "vscode";
import { JobManager } from "../../config";
import { JobInfo } from "../../connection/manager";
import { TransactionEndType } from "../../connection/types";
import { Db2foriOutput } from "../../extension";
import { sqlLanguageStatus } from "../../language/providers";
import { setCancelButtonVisibility } from "../results";
import { ConfigGroup, ConfigManager } from "./ConfigManager";
import { editJobUi } from "./editJob";
import { SelfValue, selfCodesMap } from "./selfCodes/nodes";
import { SelfCodesQuickPickItem } from "./selfCodes/selfCodesBrowser";
import { updateStatusBar } from "./statusBar";

const selectJobCommand = `vscode-db2i.jobManager.selectJob`;
const splitLibraries = (value: string) => value.split(/[\s,]+/).filter(lib => lib.length > 0);
const activeColor = new vscode.ThemeColor(`minimapGutter.addedBackground`);

export class JobManagerView implements TreeDataProvider<any> {
  private _onDidChangeTreeData: vscode.EventEmitter<vscode.TreeItem | undefined | null | void> = new vscode.EventEmitter<vscode.TreeItem | undefined | null | void>();
  readonly onDidChangeTreeData: vscode.Event<vscode.TreeItem | undefined | null | void> = this._onDidChangeTreeData.event;

  constructor(context: vscode.ExtensionContext) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`vscode-db2i.jobManager.refresh`, () => this.refresh()),

      ...ConfigManager.initialiseSaveCommands(),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.editDefaultSelf`, () => {
        vscode.commands.executeCommand('workbench.action.openSettings', 'vscode-db2i.jobManager.jobSelfDefault');
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.newJob`, async (options?: JDBCOptions, name?: string) => {
        if (options && 'contextValue' in options) {
          // This happens because the button is clickable from the Job Manager title bar.
          options = undefined;
        }

        try {
          updateStatusBar({ newJob: true });
          await window.withProgress({ location: { viewId: `jobManager` } }, async () => await JobManager.newJob(options, name));
        } catch (e: any) {
          window.showErrorMessage(e.message);
        }

        this.refresh();
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.closeJob`, async (node?: SQLJobItem) => {
        if (node) {
          const id = node.label as string;
          let selected = JobManager.getJob(id);

          if (selected) {

            if (selected.job.underCommitControl()) {
              const uncommitted = await selected.job.getPendingTransactions();

              if (uncommitted > 0) {
                const decision = await vscode.window.showWarningMessage(
                  `Cannot end job yet`,
                  {
                    modal: true,
                    detail: `You have ${uncommitted} uncommitted change${uncommitted !== 1 ? `s` : ``}.`
                  },
                  `Commit and end`,
                  `Rollback and end`
                );

                switch (decision) {
                  case `Commit and end`:
                    await selected.job.endTransaction(TransactionEndType.COMMIT);
                    break;
                  case `Rollback and end`:
                    await selected.job.endTransaction(TransactionEndType.ROLLBACK);
                    break;
                  default:
                    // Actually... don't end the job
                    return;
                }
              }
            }

            await JobManager.closeJobByName(id);
            this.refresh();
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.viewJobLog`, async (node?: SQLJobItem) => {
        const id = node ? node.label as string : undefined;
        const selected = id ? JobManager.getJob(id) : JobManager.getSelection();
        if (selected?.job.id) {
          await vscode.commands.executeCommand('code-for-ibmi.showJobLog', selected.job.id);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.copyJobId`, async (node?: SQLJobItem) => {
        const id = node ? node.label as string : undefined;
        const selected = id ? JobManager.getJob(id) : JobManager.getSelection();
        if (selected?.job.id) {
          await env.clipboard.writeText(selected.job.id);
          window.showInformationMessage(`Copied ${selected.job.id} to clipboard.`);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.editJobProps`, async (node?: SQLJobItem) => {
        const id = node ? node.label as string : undefined;
        let selected = id ? JobManager.getJob(id) : JobManager.getSelection();
        if (selected) {
          // With system naming the library list is changed on the running job (Change Library List), not here
          const excludeOptions: (keyof JDBCOptions)[] = selected.job.getNaming() === `system` ? [`libraries`] : [];

          editJobUi(selected.job.options, selected.name, excludeOptions).then(newOptions => {
            if (newOptions) {
              window.withProgress({ location: ProgressLocation.Window }, async (progress) => {
                progress.report({ message: `Ending current job` });

                await JobManager.closeJobById(selected.job);

                progress.report({ message: `Starting new job` });

                try {
                  selected.job = await JobManager.newJob(newOptions);
                } catch (e) {
                  window.showErrorMessage(`Failed to start new job with updated properties.`);
                }

                this.refresh();
              })
            }
          })
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.changeLibraryList`, async (node?: SQLJobItem) => {
        const id = node ? node.label as string : undefined;
        const selected = id ? JobManager.getJob(id) : JobManager.getSelection();
        if (selected) {
          const current = await selected.job.getLibraryList();
          const input = await window.showInputBox({
            title: `Change library list for ${selected.name}`,
            prompt: `Libraries separated by commas or spaces. The first entry is the current library. Applied to the running job with CHGLIBL.`,
            value: current.join(`, `),
            validateInput: (value) => {
              const invalid = splitLibraries(value).find(lib => !/^[A-Z$#@][A-Z0-9$#@_.]{0,9}$/i.test(lib));
              return invalid ? `${invalid} is not a valid library name.` : undefined;
            }
          });

          if (input !== undefined) {
            try {
              await selected.job.setLibraryList(splitLibraries(input));
            } catch (e: any) {
              window.showErrorMessage(`Failed to change library list. ${e.message}`);
            }

            this.refresh();
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.editSelfCodes`, async (node?: SQLJobItem) => {
        const id = node ? node.label as string : undefined;
        let selected = id ? JobManager.getJob(id) : JobManager.getSelection();
        if (selected) {
          try {
            const currentSelfCodes: SelfValue = selected.job.getSelfCode();
            const selfCodeItems: SelfCodesQuickPickItem[] = selfCodesMap.map(
              (code) => new SelfCodesQuickPickItem(code)
            );
            const currentSelfCodeItems: SelfCodesQuickPickItem[] =
              selfCodeItems.filter((item) =>
                currentSelfCodes ? currentSelfCodes.includes(item.label) : false
              );

            const quickPick = vscode.window.createQuickPick();
            quickPick.title = `Set logging level for SELF`;
            quickPick.canSelectMany = false;
            quickPick.matchOnDetail = true;
            quickPick.items = [
              {
                kind: vscode.QuickPickItemKind.Separator,
                label: "Current logging level",
              },
              ...currentSelfCodeItems,
              {
                kind: vscode.QuickPickItemKind.Separator,
                label: "Available logging levels",
              },
              ...selfCodeItems.filter((item) =>
                currentSelfCodeItems
                  ? !currentSelfCodeItems.includes(item)
                  : true
              ),
            ];

            quickPick.selectedItems = currentSelfCodeItems;

            quickPick.onDidChangeSelection(async () => {
              const selections = quickPick.selectedItems;
              // SET SYSIBMADM.SELFCODES = SYSIBMADM.VALIDATE_SELF('-514, -204, -501, +30, -199');
              if (selections && selections[0] && selections[0].label !== currentSelfCodes) {
                const code = selections[0].label as SelfValue;
                try {
                  await selected.job.setSelfState(code);
                  vscode.window.showInformationMessage(`Applied SELF code: ${code}`);
                  quickPick.hide();
                  quickPick.dispose();
                } catch (e) {
                  vscode.window.showErrorMessage(`Cannot set SELF Code: ${code}\n ${e}`)
                }
              }
            });
            quickPick.show();
          } catch (e: any) {
            vscode.window.showErrorMessage(e.message);
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.enableTracing`, async (node?: SQLJobItem) => {
        if (node) {
          const id = node.label as string;
          const selected = JobManager.getJob(id);
          if (selected) {
            Db2foriOutput.writeOutput(`Enabling tracing for ${selected.name} (${selected.job.id})`, true);
            selected.job.setTraceConfig("IN_MEM", "DATASTREAM");
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.getTrace`, async (node?: SQLJobItem) => {
        if (node) {
          const id = node.label as string;
          const selected = JobManager.getJob(id);
          if (selected) {
            const possibleFile = selected.job.getTraceFilePath();
            if (possibleFile) {
              // Trace was written to a file
              vscode.workspace.openTextDocument(Uri.from({
                scheme: `streamfile`,
                path: possibleFile
              })).then(doc => {
                vscode.window.showTextDocument(doc);
              });

            } else {
              // This likely means IN_MEM was used
              const trace = await selected.job.getTraceData();
              if (trace.success) {
                vscode.workspace.openTextDocument({
                  content: trace.tracedata.trim()
                }).then(doc => {
                  vscode.window.showTextDocument(doc);
                })

              } else {
                Db2foriOutput.writeOutput(`Unable to get trace data for ${selected.name} (${selected.job.id}):`, true);
                Db2foriOutput.writeOutput(trace.error);
              }
            }
          }
        }
      }),
      vscode.commands.registerCommand(`vscode-db2i.jobManager.jobCommit`, async (node?: SQLJobItem) => {
        const id = node ? node.label as string : undefined;
        let selected = id ? JobManager.getJob(id) : JobManager.getSelection();
        if (selected) {
          if (selected.job.underCommitControl()) {
            const result = await selected.job.endTransaction(TransactionEndType.COMMIT);
            if (!result.success) {
              vscode.window.showErrorMessage(`Failed to commit. ` + result.error);
            }

            this.refresh();
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.jobRollback`, async (node?: SQLJobItem) => {
        const id = node ? node.label as string : undefined;
        let selected = id ? JobManager.getJob(id) : JobManager.getSelection();
        if (selected) {
          if (selected.job.underCommitControl()) {
            try {
              const result = await selected.job.endTransaction(TransactionEndType.ROLLBACK);
              if (!result.success) {
                vscode.window.showErrorMessage(`Failed to rollback. ` + result.error);
              }
            } catch (e: any) {
              vscode.window.showErrorMessage(`Failed to rollback. ` + e.message);
            }

            this.refresh();
          }
        }
      }),

      vscode.commands.registerCommand(selectJobCommand, async (selectedName: string) => {
        if (selectedName) {
          JobManager.setSelection(selectedName);
          this.refresh();
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.jobManager.endAll`, async (node?: SQLJobItem) => {
        await JobManager.endAll();
        this.refresh();
      })
    )
  }

  static setVisible(visible: boolean) {
    commands.executeCommand(`setContext`, `vscode-db2i:jobManager`, visible).then(() => {
      if (visible) {
        commands.executeCommand(`vscode-db2i.jobManager.refresh`);
      }
    });
  }

  refresh() {
    this._onDidChangeTreeData.fire();

    const selectedJob = JobManager.getSelection();

    // Read the job status before updating the status bar: updateStatusBar may send
    // queries (current schema, library list, pending transactions) that mark the job
    // as busy straight away, which would leave the Cancel button showing.
    setCancelButtonVisibility(selectedJob?.job.getStatus() === "busy");
    updateStatusBar();
    sqlLanguageStatus.setState(selectedJob !== undefined);
    commands.executeCommand(
      `setContext`,
      `vscode-db2i:jobManager.hasJob`,
      selectedJob !== undefined
    );
  }

  getTreeItem(element: vscode.TreeItem) {
    return element;
  }

  async getChildren(element: ConfigGroup): Promise<SQLJobItem[]> {
    if (element) {
      return ConfigManager.getConfigTreeItems();

    } else {
      let nodes =
        JobManager
          .getRunningJobs()
          .map((info, index) => new SQLJobItem(info, index === JobManager.selectedJob));

      if (ConfigManager.hasSavedItems()) {
        nodes.push(new ConfigGroup());
      }

      return nodes;
    }
  }
}

export class SQLJobItem extends vscode.TreeItem {
  constructor(jobInfo: JobInfo, active: boolean = false) {
    super(jobInfo.name, TreeItemCollapsibleState.None);

    this.contextValue = `sqlJob`;
    this.description = jobInfo.job.id;

    this.command = {
      command: selectJobCommand,
      arguments: [jobInfo.name],
      title: `Switch job`
    };

    this.iconPath = new vscode.ThemeIcon(active ? `layers-active` : `layers`, (active ? activeColor : undefined));
  }
}
