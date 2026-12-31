
import * as vscode from "vscode";
import { ThemeIcon, TreeItem, window, workspace } from "vscode";
import { getInstance } from "../../base";
import { CrudType, generateCrudStatement } from "../../database/crud";
import Schemas, { InternalTypes, SQLType } from "../../database/schemas";
import Table from "../../database/table";

import Configuration from "../../configuration";

import { parse } from "csv/sync";
import { TextDecoder } from "util";
import Callable from "../../database/callable";
import Statement from "../../database/statement";
import { BasicSQLObject } from "../../types";
import Types from "../types";
import { setConstraintEnabled, showConstraintStateStatement } from "./constraint";
import { getCopyUi } from "./copyUI";
import { getMaterializedTableTooltip, refreshMaterializedTable, showRefreshStatement } from "./materializedTable";
import { MTI_ACTIONS, pickMTIAction } from "./mti";
import { ADVISED_INDEX_ACTIONS, pickAdvisedIndexAction } from "./advisedIndexes";
import { alignToColumn, changeCache, changeNextValue, getSequenceTooltip, SequenceTarget, showRestartStatement, showValueStatement } from "./sequence";
import { changeVariableValue, getVariableTooltip, showGetVariableStatement, showSetVariableStatement } from "./variable";
import { runDataTableRowAction } from "../html/dataTable";
import { getAuthoritiesStatement, getIndexesStatement, getMTIStatement, getObjectLocksStatement, getRecordLocksStatement, getRelatedObjects, getRoutineCallStatement, RoutineInvocation } from "./statements";

const itemIcons = new Map(Object.entries({
  "table": `split-horizontal`,
  "procedure": `run`,
  "function": `run`,
  "alias": `symbol-reference`,
  "view": `symbol-constant`,
  "type": `symbol-parameter`,
  "trigger": `play`,
  "variable": `symbol-value`,
  "index": `list-tree`,
  "logical": `symbol-interface`,
  "mask": `map-vertical`,
  "constraint": `lock`,
  "receiver": `inbox`,
  "journal": `note`,
  "permission": `key`,
  "sequence": `file-binary`,
  "package": `package`
}));

/** How long the tooltips of sequences, variables and materialized query tables are kept, in milliseconds */
const TOOLTIP_EXPIRATION = 10000;

/** From the tree: what was right-clicked. From the Command Palette: asked for, defaulting to *ALL. */
async function workWithTarget(title: string, object?: SQLObject | SchemaItem): Promise<{ schema: string, table?: string } | undefined> {
  if (object) {
    return { schema: object.schema, table: `name` in object ? object.name : undefined };
  }

  const libraryInput = await vscode.window.showInputBox({
    title,
    prompt: `Library to work with, or *ALL for every library`,
    placeHolder: `*ALL`,
    value: `*ALL`
  });

  if (libraryInput === undefined) return undefined;

  const tableInput = await vscode.window.showInputBox({
    title,
    prompt: `Table to work with, or *ALL for every table`,
    placeHolder: `*ALL`,
    value: `*ALL`
  });

  if (tableInput === undefined) return undefined;

  // Fold to uppercase unless delimited, as the SQL name would be
  const toName = (input: string) => Statement.noQuotes(Statement.delimName(input.trim() || `*ALL`, true));
  return { schema: toName(libraryInput), table: toName(tableInput) };
}

export default class SchemaBrowser {
  private readonly emitter: vscode.EventEmitter<any | undefined | null | void>;
  readonly onDidChangeTreeData: vscode.Event<any | undefined | null | void>;

  private readonly cache: Map<string, vscode.TreeItem[]> = new Map;
  private readonly filters: Map<string, string> = new Map;

  /** The schemas currently in the tree, by catalog name */
  private readonly schemaNodes: Map<string, Schema> = new Map;

  /** The active search. While it is set, its schema only shows the matching objects, grouped by type. */
  private search?: ObjectSearch;

  /** Set once the view is created. Needed to read the selection and to reveal search results. */
  treeView?: vscode.TreeView<vscode.TreeItem>;

  constructor(context: vscode.ExtensionContext) {
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    this.enableManageCommand(true);

    context.subscriptions.push(
      vscode.commands.registerCommand(`vscode-db2i.refreshSchemaBrowser`, async () => this.refreshKeepingFilters()),

      /** Manage the schemas listed in the Schema Browser */
      vscode.commands.registerCommand(`vscode-db2i.manageSchemaBrowserList`, async () => {
        // Disable the command while it is running
        this.enableManageCommand(false);
        try {
          const config = getInstance().getConnection().getConfig();
          // Get the list of schemas currently selected for display
          const currentSchemas = config[`databaseBrowserList`] || [];
          ;
          // Get all the schemas on the system.  This might take a while, so display a progress message to let the user know something is happening.
          const allSchemas: BasicSQLObject[] = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Window,
            title: `Retrieving schemas for ${config.name}...`
          }, async () => await Schemas.getObjects('', [`schemas`]));

          // Create an array of SchemaQuickPickItem representing the currently selected schemas
          const selectedItems: SchemaQuickPickItem[] = allSchemas.filter(schema => currentSchemas.includes(Statement.delimName(schema.name))).map(object => new SchemaQuickPickItem(object));
          // Prepare the QuickPick window
          const quickPick = vscode.window.createQuickPick();
          quickPick.title = `Schema Browser - ${config.name}`;
          quickPick.canSelectMany = true;
          quickPick.matchOnDetail = true;
          // Build the quick pick list with two sections, selected schemas first, followed by the remaining available schemas on the system
          quickPick.items = [
            { kind: vscode.QuickPickItemKind.Separator, label: "Currently selected schemas" },
            ...selectedItems,
            { kind: vscode.QuickPickItemKind.Separator, label: "Available schemas" },
            ...allSchemas.filter(schema => !currentSchemas.includes(Statement.delimName(schema.name))).map(object => new SchemaQuickPickItem(object))
          ];
          // Set the selected items
          quickPick.selectedItems = selectedItems;
          // Process the selections
          quickPick.onDidAccept(() => {
            const selections = quickPick.selectedItems;
            if (selections) {
              config[`databaseBrowserList`] = selections.map(selection => selection.label);
              getInstance().setConfig(config);
              this.refresh();
            }
            quickPick.hide()
          })
          quickPick.onDidHide(() => quickPick.dispose());
          quickPick.show();
        } catch (e: any) {
          vscode.window.showErrorMessage(e.message);
        } finally {
          // We're done, enable the command
          this.enableManageCommand(true);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.filterDatabaseObjectTypes`, async () => {
        const currentTypes = Configuration.get<Record<string, boolean>>(`schemaBrowser.databaseObjectTypes`);
        if (currentTypes) {
          const quickPickItems = Object.keys(currentTypes).map((key) => {
            return {
              label: key, picked: currentTypes[key]
            }
          });
          const selectedTypes = await window.showQuickPick(quickPickItems, {
            title: `Select which database object types should be shown`,
            canPickMany: true
          });
          if (selectedTypes) {
            const unselectedTypes: Record<string, boolean> = {};
            for (const key of Object.keys(currentTypes)) {
              if (!selectedTypes.find(type => type.label === key)) {
                unselectedTypes[key] = false;
              }
            }
            Configuration.set(`schemaBrowser.databaseObjectTypes`, unselectedTypes);
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.removeSchemaFromSchemaBrowser`, async (node: SchemaItem) => {
        if (node) {
          //Running from right click
          const config = getInstance().getConnection().getConfig();
          const schemas: string[] = config[`databaseBrowserList`];
          const index = schemas.findIndex(file => file === node.label)
          if (index >= 0) {
            schemas.splice(index, 1);
          }

          await getInstance().setConfig(config);
          this.refresh();
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.loadMoreItems`, async (schema, type) => {
        if (schema && type) {
          await this.fetchData(schema, type, true);
          this.refresh();
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.generateSQL`, async (object: SQLObject) => {
        if (object) {
          vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Generating SQL` }, async () => {
            try {
              const content = await Schemas.generateSQL(object.schema, object.uniqueName(), object.type.toUpperCase());
              const textDoc = await vscode.workspace.openTextDocument({ language: `sql`, content });
              await vscode.window.showTextDocument(textDoc);
            } catch (e: any) {
              vscode.window.showErrorMessage(e.message);
            }
          });
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.generateSQLWithConstraints`, async (object: SQLObject) => {
        if (object) {
          vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Generating SQL with Inline Constraints` }, async () => {
            try {
              const content = await Schemas.generateSQL(object.schema, object.uniqueName(), object.type.toUpperCase(), false, true);
              const textDoc = await vscode.workspace.openTextDocument({ language: `sql`, content });
              await vscode.window.showTextDocument(textDoc);
            } catch (e: any) {
              vscode.window.showErrorMessage(e.message);
            }
          });
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.generateSQLWithoutConstraints`, async (object: SQLObject) => {
        if (object) {
          vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Generating SQL with Separate ALTER Statements` }, async () => {
            try {
              const content = await Schemas.generateSQL(object.schema, object.uniqueName(), object.type.toUpperCase(), false, false);
              const textDoc = await vscode.workspace.openTextDocument({ language: `sql`, content });
              await vscode.window.showTextDocument(textDoc);
            } catch (e: any) {
              vscode.window.showErrorMessage(e.message);
            }
          });
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.generateInsertStatement`, async (object: SQLObject) => this.openCrudStatement(object, `INSERT`)),

      vscode.commands.registerCommand(`vscode-db2i.generateUpdateStatement`, async (object: SQLObject) => this.openCrudStatement(object, `UPDATE`)),

      vscode.commands.registerCommand(`vscode-db2i.generateDeleteStatement`, async (object: SQLObject) => this.openCrudStatement(object, `DELETE`)),
      
      vscode.commands.registerCommand(`vscode-db2i.generateRoutineCall`, async (object: SQLObject) => {
        if (object && Schemas.isRoutineType(object.type)) {
          try {
            const content = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Generating call statement` }, async () => {
              // The specific name resolves overloaded routines to the signature that was picked
              const specificName = object.uniqueName();
              const [signature] = await Callable.getSignaturesFor(object.schema, [specificName]);

              let invocation: RoutineInvocation = `PROCEDURE`;
              if (object.type === `function`) {
                invocation = (await Callable.getFunctionType(object.schema, specificName)) === `TABLE` ? `TABLE` : `SCALAR`;
              }

              return getRoutineCallStatement(object.schema, object.name, signature ? signature.parms : [], invocation);
            });

            const textDoc = await vscode.workspace.openTextDocument({ language: `sql`, content });
            await vscode.window.showTextDocument(textDoc);
          } catch (e: any) {
            vscode.window.showErrorMessage(e.message);
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.getRelatedObjects`, async (object: SQLObject) => {
        if (object) {
          const content = getRelatedObjects(object.schema, object.name);

          vscode.commands.executeCommand(`vscode-db2i.runEditorStatement`, {
            content,
            qualifier: `statement`,
            open: false,
          });
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.mtiActions`, async (object?: SQLObject | SchemaItem) => {
        const selection = await workWithTarget(`Work with MTIs`, object);
        if (!selection) return;

        // Refresh via the callback once a job is actually submitted, not on this call's return
        await pickMTIAction(selection.schema, selection.table, () => this.refreshKeepingFilters());
      }),

      vscode.commands.registerCommand(`vscode-db2i.mti.createIndex`, (context) => runDataTableRowAction(MTI_ACTIONS.createIndex, context)),
      vscode.commands.registerCommand(`vscode-db2i.mti.showStatement`, (context) => runDataTableRowAction(MTI_ACTIONS.showStatement, context)),

      vscode.commands.registerCommand(`vscode-db2i.getIndexes`, async (object: SQLObject) => {
        if (object) {
          const content = getIndexesStatement(object.schema, object.name);
          vscode.commands.executeCommand(`vscode-db2i.runEditorStatement`, {
            content,
            qualifier: `statement`,
            open: false,
          });
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.getAuthorities`, async (object: SQLObject) => {
        if (object) {
          const content = getAuthoritiesStatement(object.schema, object.name, object.type.toUpperCase(), object.tableType);
          vscode.commands.executeCommand(`vscode-db2i.runEditorStatement`, {
            content,
            qualifier: `statement`,
            open: false,
          });
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.getObjectLocks`, async (object: SQLObject) => {
        if (object) {
          const content = getObjectLocksStatement(object.schema, object.name, object.type.toUpperCase(), object.tableType);
          vscode.commands.executeCommand(`vscode-db2i.runEditorStatement`, {
            content,
            qualifier: `statement`,
            open: false,
          });
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.getRecordLocks`, async (object: SQLObject) => {
        if (object) {
          const content = getRecordLocksStatement(object.schema, object.name);
          vscode.commands.executeCommand(`vscode-db2i.runEditorStatement`, {
            content,
            qualifier: `statement`,
            open: false,
          });
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.advisedIndexes`, async (object?: SQLObject | SchemaItem) => {
        const selection = await workWithTarget(`Work with Advised Indexes`, object);
        if (!selection) return;

        await pickAdvisedIndexAction(selection.schema, selection.table, () => this.refreshKeepingFilters());
      }),

      vscode.commands.registerCommand(`vscode-db2i.advisedIndexes.createIndex`, (context) => runDataTableRowAction(ADVISED_INDEX_ACTIONS.createIndex, context)),
      vscode.commands.registerCommand(`vscode-db2i.advisedIndexes.showStatement`, (context) => runDataTableRowAction(ADVISED_INDEX_ACTIONS.showStatement, context)),
      vscode.commands.registerCommand(`vscode-db2i.advisedIndexes.remove`, (context) => runDataTableRowAction(ADVISED_INDEX_ACTIONS.remove, context)),

      vscode.commands.registerCommand(`vscode-db2i.clearAdvisedIndexes`, async (object: SQLObject | SchemaItem) => {
        if (object) {
          const isObject = `name` in object;
          let result;

          result = await vscode.window.showWarningMessage(`Are you sure you want to clear all of the advised index rows from the Index Advisor for ${object.schema}${isObject ? `${object.name}` : ''}?`, {
            modal: true,
          }, 'Yes', 'No');

          if (result === 'Yes') {
            try {
              await Schemas.clearAdvisedIndexes(object.schema, isObject ? object.name : undefined);
            } catch (e: any) {
              vscode.window.showErrorMessage(e.message);
            }
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.deleteObject`, async (object: SQLObject) => {
        if (object) {
          const result = await vscode.window.showWarningMessage(`Are you sure you want to delete ${object.name}?`, {
            modal: true,
          }, 'Yes', 'No');

          if (result === 'Yes') {
            try {
              await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: `Deleting ${object.name}...`
              }, async () => {
                await Schemas.deleteObject(object.schema, object.uniqueName(), object.type, object.basedOn?.name, object.constraintType);
              });

              vscode.window.showInformationMessage(`${object.name} deleted`);
              await this.refreshKeepingFilters();
            } catch (e: any) {
              vscode.window.showErrorMessage(e.message);
            }
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.enableTrigger`, (object?: SQLObject) => this.setTriggerEnabled(object, true)),
      vscode.commands.registerCommand(`vscode-db2i.disableTrigger`, (object?: SQLObject) => this.setTriggerEnabled(object, false)),
      // Same as generateSQL, with a title that fits in the submenu
      vscode.commands.registerCommand(`vscode-db2i.generateCreateStatement`, (object?: SQLObject) => vscode.commands.executeCommand(`vscode-db2i.generateSQL`, object)),
      vscode.commands.registerCommand(`vscode-db2i.generateEnableTrigger`, (object?: SQLObject) => this.openTriggerStateStatement(object, true)),
      vscode.commands.registerCommand(`vscode-db2i.generateDisableTrigger`, (object?: SQLObject) => this.openTriggerStateStatement(object, false)),

      ...[true, false].flatMap(enabled => [
        vscode.commands.registerCommand(`vscode-db2i.${enabled ? `enable` : `disable`}Constraint`, async (object?: SQLObject) => {
          if (object && await setConstraintEnabled(object, enabled)) {
            await this.refreshKeepingFilters();
          }
        }),
        vscode.commands.registerCommand(`vscode-db2i.generate${enabled ? `Enable` : `Disable`}Constraint`, async (object?: SQLObject) => {
          if (object) {
            await showConstraintStateStatement(object, enabled);
          }
        })
      ]),

      vscode.commands.registerCommand(`vscode-db2i.refreshMaterializedTable`, async (object?: SQLObject) => {
        if (object) {
          await refreshMaterializedTable({ schema: object.schema, table: object.name });
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.generateRefreshTable`, async (object?: SQLObject) => {
        if (object) {
          await showRefreshStatement({ schema: object.schema, table: object.name });
        }
      }),

      ...Object.entries<(target: SequenceTarget) => Promise<boolean>>({
        changeSequenceValue: changeNextValue,
        alignSequence: alignToColumn,
        changeSequenceCache: changeCache
      }).map(([command, action]) => vscode.commands.registerCommand(`vscode-db2i.${command}`, async (object?: SQLObject) => {
        if (object && await action(object)) {
          await this.refreshKeepingFilters();
        }
      })),

      vscode.commands.registerCommand(`vscode-db2i.generateNextValue`, async (object?: SQLObject) => {
        if (object) {
          await showValueStatement(object, `NEXT`);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.generatePreviousValue`, async (object?: SQLObject) => {
        if (object) {
          await showValueStatement(object, `PREVIOUS`);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.generateRestartSequence`, async (object?: SQLObject) => {
        if (object) {
          await showRestartStatement(object);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.changeVariableValue`, async (object?: SQLObject) => {
        if (object && await changeVariableValue(object)) {
          // Only its tooltip is different
          this.refresh(object);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.generateGetVariable`, async (object?: SQLObject) => {
        if (object) {
          await showGetVariableStatement(object);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.generateSetVariable`, async (object?: SQLObject) => {
        if (object) {
          await showSetVariableStatement(object);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.renameObject`, async (object: SQLObject) => {
        if (object) {
          const name = await vscode.window.showInputBox({
            title: "New Name",
            prompt: "Enter new name",
            value: object.name
          });

          if (name !== "") {
            if (name) {
              try {
                await vscode.window.withProgress({
                  location: vscode.ProgressLocation.Notification,
                  title: `Renaming ${object.name}...`
                }, async () => {
                  await Schemas.renameObject(object.schema, object.name, name, object.type);
                });

                vscode.window.showInformationMessage(`Renamed ${object.name} to ${name}`);
                await this.refreshKeepingFilters();
              } catch (e: any) {
                vscode.window.showErrorMessage(e.message);
              }
            }
          } else {
            vscode.window.showErrorMessage(`Name cannot be blank`);
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.clearData`, async (object: SQLObject) => {
        if (object) {
          const result = await vscode.window.showWarningMessage(`Are you sure you want to clear ${object.name}?`, {
            modal: true,
          }, 'Yes', 'No');

          if (result === 'Yes') {
            try {
              await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: `Clearing ${object.name}...`
              }, async () => {
                await Table.clearFile(object.system.schema, object.system.name);
              });

              vscode.window.showInformationMessage(`${object.name} cleared`);
            } catch (e: any) {
              vscode.window.showErrorMessage(e.message);
            }
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.copyData`, async (object: SQLObject) => {
        if (object) {
          const page = await getCopyUi().loadPage<any>((`Copy File - ${object.schema}.${object.name}`));

          if (page && page.data) {
            const data = page.data;
            page.panel.dispose();

            if (data.buttons == 'copy') {
              try {
                await vscode.window.withProgress({
                  location: vscode.ProgressLocation.Notification,
                  title: `Copying ${object.name}...`
                }, async () => {
                  await Table.copyFile(object.system.schema, object.system.name, data);
                });

                vscode.window.showInformationMessage(`Table copied`);
                await this.refreshKeepingFilters();
              } catch (e: any) {
                vscode.window.showErrorMessage(e.message);
              }
            }
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.getResultSet`, async (object: SQLObject) => {
        if (object && object instanceof SQLObject) {
          const content = `SELECT * FROM ${Statement.delimName(object.schema)}.${Statement.delimName(object.name)} as a`;
          vscode.commands.executeCommand(`vscode-db2i.runEditorStatement`, {
            content,
            qualifier: `statement`,
            open: true,
          });
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.setSchemaFilter`, async (node: SchemaItem) => {
        if (node) {
          const value = await vscode.window.showInputBox({
            title: `Set filter for ${node.schema}`,
            value: this.filters.get(node.schema),
            placeHolder: `NAME, NAME*, *NAME*`,
            prompt: `Show objects with this name (case-insensitive). Use '*' as wildcard anywhere. Blank to reset.`,
          });

          // Undefined means cancelled, while blank resets the filter
          if (value !== undefined) {
            if (value.trim()) {
              this.filters.set(node.schema, value.trim());
            } else {
              this.filters.delete(node.schema);
            }

            // The search takes precedence over the filter, so it would hide the filter just set
            if (this.search?.schema === toSchemaName(node.schema)) {
              this.setSearch(undefined);
            }

            updateSchemaNode(node, this.filters.get(node.schema));
            this.updateFilterContext();
            this.refresh(node);
          }
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.clearSchemaFilter`, (node?: Schema) => {
        if (node) {
          this.filters.delete(node.schema);
          if (this.search?.schema === toSchemaName(node.schema)) {
            this.setSearch(undefined);
          }

          this.updateNode(node);
          this.updateFilterContext();
          this.refresh(node);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.findSchemaObject`, async (node?: Schema) => {
        try {
          await this.findObject(node);
        } catch (e: any) {
          vscode.window.showErrorMessage(e.message);
        }
      }),

      vscode.commands.registerCommand(`vscode-db2i.clearAllSchemaFilters`, () => {
        this.filters.clear();
        this.setSearch(undefined);
        this.refresh();
      }),

      vscode.commands.registerCommand(`vscode-db2i.importDataContextMenu`, async () => {
        vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Generating SQL` }, async (arg?: any) => {
          try {
            const data = vscode.window.activeTextEditor?.document.getText();
            const uri = vscode.window.activeTextEditor?.document.uri;
            if (data && uri) {
              await this.generateInsert(uri, data);
            }
          } catch (e: any) {
            vscode.window.showErrorMessage(e.message);
          }
        });
      }),

      vscode.commands.registerCommand(`vscode-db2i.importData`, async () => {
        vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Generating SQL` }, async (arg?: any) => {
          try {
            const uri = await this.pickFile();
            if (!uri) { return; }
            const data = await this.readFile(uri);

            await this.generateInsert(uri, data);
          } catch (e: any) {
            vscode.window.showErrorMessage(e.message);
          }
        });
      }),

      workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('vscode-db2i.schemaBrowser.databaseObjectTypes')) {
          this.refresh();
        }
      })
    )
  }

  /** The schema to search: the one right-clicked, else the one the selection belongs to, else asked for. */
  private async getSearchSchema(node?: Schema): Promise<Schema | undefined> {
    if (node instanceof Schema) return node;

    const selected = this.treeView?.selection[0];
    if (selected instanceof Schema) return selected;
    if (selected && `schema` in selected) {
      const current = this.schemaNodes.get(selected.schema as string);
      if (current) return current;
    }

    // Use the nodes the tree already knows. There are none if the view has not been rendered yet.
    if (this.schemaNodes.size === 0) await this.getChildren();
    const schemas = [...this.schemaNodes.values()];
    if (schemas.length === 0) {
      vscode.window.showInformationMessage(`There are no schemas in the Schema Browser to search.`);
      return;
    }
    if (schemas.length === 1) return schemas[0];

    const picked = await vscode.window.showQuickPick(
      schemas.map(schema => ({ label: schema.schema, iconPath: new ThemeIcon(`database`), schema })),
      { title: `Find object`, placeHolder: `Schema to search` }
    );
    return picked?.schema;
  }

  /** Asks for an object name and shows the matching objects of the current schema in the tree */
  private async findObject(node?: Schema) {
    const schema = await this.getSearchSchema(node);
    if (!schema) return;

    const schemaName = toSchemaName(schema.schema);
    const input = await vscode.window.showInputBox({
      title: `Find object in ${schema.schema}`,
      value: this.search?.schema === schemaName ? this.search.text : undefined,
      placeHolder: `NAME, NAME*, *NAME*`,
      prompt: `Show objects with this name (case-insensitive). Use '*' as wildcard anywhere. Blank to clear the search.`,
    });
    if (input === undefined) return;

    const text = Statement.noQuotes(input.trim());
    if (!text) {
      this.setSearch(undefined);
      return;
    }

    const search = await vscode.window.withProgress(
      { location: { viewId: `schemaBrowser` } },
      () => this.runSearch(schemaName, text)
    );

    const objects = search.groups.flatMap(group => group.objects || []);
    if (objects.length === 0) {
      vscode.window.showInformationMessage(`No objects matching '${text}' found in ${schema.schema}.`);
      return;
    }

    this.setSearch(search);

    if (this.treeView) {
      await this.treeView.reveal(this.schemaNodes.get(schemaName) || schema, { select: false, focus: false, expand: true });
      if (objects.length === 1) {
        await this.treeView.reveal(objects[0], { select: true, focus: true });
      }
    }
  }

  /** Looks up the objects matching the text, without showing them yet. Only the types shown in the tree are considered. */
  private async runSearch(schema: string, text: string): Promise<ObjectSearch> {
    // Delimited, or a mixed case schema would be folded to uppercase
    const groups = getSchemaItems(Statement.delimName(schema));
    const types = groups.map(group => group.contextValue as SQLType);
    const limit = this.getPageSize();
    const objects = types.length > 0 ? await Schemas.getObjects(schema, types, { filter: text, sort: true, limit: limit + 1, viewOperations: true }) : [];

    const more = objects.length > limit;
    if (more) objects.pop();

    return {
      schema,
      text,
      label: `'${text}': ${objects.length}${more ? `+` : ``} found`,
      groups: this.groupMatches(groups, objects, text)
    };
  }

  /** Puts the objects in the group of their type, already expanded. Groups without objects are left out. */
  private groupMatches(groups: SchemaItem[], objects: BasicSQLObject[], text: string): SchemaItem[] {
    for (const group of groups) {
      group.objects = objects.filter(object => object.type === group.contextValue).map(object => new SQLObject(object));
      group.description = String(group.objects.length);
      group.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
      // VS Code remembers which nodes were collapsed. An id for each text makes the groups of a new one start
      // expanded, while those the user collapsed stay so when the same text is refreshed.
      group.id = `match-${group.schema}-${group.contextValue}-${text}`;
    }

    return groups.filter(group => group.objects?.length);
  }

  /** Starts, replaces or clears the search, and updates the schemas involved */
  private setSearch(search?: ObjectSearch) {
    const schemas = new Set([this.search?.schema, search?.schema]);
    this.search = search;
    this.updateFilterContext();

    for (const schema of schemas) {
      const node = schema && this.schemaNodes.get(schema);
      if (node) {
        this.updateNode(node);
        this.refresh(node);
      }
    }
  }

  /** Decides whether the button to clear all the filters is shown */
  private updateFilterContext() {
    vscode.commands.executeCommand(`setContext`, `vscode-db2i:schemaBrowserFiltered`, this.search !== undefined || this.filters.size > 0);
  }

  private updateNode(node: Schema) {
    const search = this.search?.schema === toSchemaName(node.schema) ? this.search : undefined;
    updateSchemaNode(node, this.filters.get(node.schema), search?.label);
  }

  private async setTriggerEnabled(object: SQLObject | undefined, enabled: boolean) {
    if (!object) return;

    // The changes made while a trigger is disabled are never seen by it, so ask first
    if (!enabled) {
      const table = `${object.basedOn.schema}.${object.basedOn.name}`;
      const result = await vscode.window.showWarningMessage(`Are you sure you want to disable ${object.name}? It will not run for changes made to ${table} until it is enabled again.`, {
        modal: true,
      }, 'Yes', 'No');
      if (result !== 'Yes') return;
    }

    try {
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: `${enabled ? `Enabling` : `Disabling`} ${object.name}...`
      }, () => Schemas.setTriggerEnabled(object.schema, object.name, enabled));

      vscode.window.showInformationMessage(`${object.name} ${enabled ? `enabled` : `disabled`}`);
      await this.refreshKeepingFilters();
    } catch (e: any) {
      vscode.window.showErrorMessage(e.message);
    }
  }

  /** Opens a new SQL editor with the statement to enable or disable the trigger. It is not executed. */
  private async openTriggerStateStatement(object: SQLObject | undefined, enabled: boolean) {
    if (object) {
      const content = `${Schemas.getTriggerStateStatement(object.schema, object.name, enabled)};`;
      const textDoc = await vscode.workspace.openTextDocument({ language: `sql`, content });
      await vscode.window.showTextDocument(textDoc);
    }
  }

  /** Opens a new SQL editor with an INSERT, UPDATE or DELETE statement for the object. It is not executed. */
  async openCrudStatement(object: SQLObject, type: CrudType) {
    if (object) {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Generating ${type} statement` }, async () => {
        try {
          const columns = await Table.getItems(object.schema, object.name);

          if (columns.length === 0) {
            throw new Error(`No columns found for ${object.schema}.${object.name}`);
          }

          const useKeyColumns = type !== `INSERT` && Configuration.get<boolean>(`schemaBrowser.crudUseKeyColumns`) !== false;
          const keyColumns = useKeyColumns ? await Table.getKeyColumns(object.schema, object.name) : [];
          const content = generateCrudStatement(type, object.schema, object.name, columns, keyColumns);

          const textDoc = await vscode.workspace.openTextDocument({ language: `sql`, content });
          await vscode.window.showTextDocument(textDoc);
        } catch (e: any) {
          vscode.window.showErrorMessage(e.message);
        }
      });
    }
  }

  async pickFile(): Promise<vscode.Uri | undefined> {
    const res = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Import',
      filters: {
        'Data files': ['csv', 'json'],
        'All files': ['*']
      }
    });
    return res?.[0];
  }

  async readFile(uri: vscode.Uri): Promise<string> {
    const ab = await vscode.workspace.fs.readFile(uri);
    return new TextDecoder('utf-8').decode(ab);
  }

  async generateInsert(uri: vscode.Uri, data: string) {
    let ext: string | undefined = (uri.fsPath.split('.').pop() || '').toLowerCase();
    if (ext != `csv` && ext != `json`) {
      ext = await vscode.window.showQuickPick(['csv', 'json'], { placeHolder: 'What format is this file?' });
      if (!ext) {
        return;
      }
    }

    let rows: any[] = [];
    let hasHeaders = true;
    if (ext === `csv`) {
      hasHeaders = (await vscode.window.showQuickPick(['Yes', 'No'], { placeHolder: 'Does the file have headers?' })) === `Yes` ? true : false;
      rows = parse(data, {
        columns: hasHeaders,
        cast: true
      });
    } else if (ext === `json`) {
      rows = JSON.parse(data);
      if (!Array.isArray(rows)) {
        throw new Error('Unsupported JSON format: expected an array of objects.');
      }
    }

    if (!rows.length) {
      vscode.window.showWarningMessage('No rows found.');
      return;
    }

    let content: string = ``;
    if (hasHeaders) {
      // Get headers using the first row of data
      const colNames = Object.keys(rows[0]);
      const cols = colNames.map(c => c.includes(` `) ? `"${c}"` : c).join(', ');

      // Generate the INSERT statement
      content = `INSERT INTO TABLE (${cols}) \nVALUES\n`;
      const allRowValues = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        let allValues = [];
        for (const col of colNames) {
          const val = row[col];
          if (typeof val === `string`) {
            allValues.push(`'${val.replace(`'`, `''`)}'`);
          } else {
            allValues.push(val);
          }
        }
        allRowValues.push(`  (${allValues.join(', ')})`);
      }
      content += allRowValues.join(`,\n`);
    } else {
      // Generate the INSERT statement
      content = `INSERT INTO TABLE \nVALUES\n`;
      const allRowValues = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        let allValues = [];
        for (let j = 0; j < row.length; j++) {
          const val = row[j];
          if (typeof val === `string`) {
            allValues.push(`'${val}'`);
          } else {
            allValues.push(val);
          }
        }
        allRowValues.push(`  (${allValues.join(', ')})`);
      }
      content += allRowValues.join(`,\n`);
    }

    content += `;`;

    // Open the generated SQL in a new file
    const textDoc = await vscode.workspace.openTextDocument({ language: `sql`, content });
    await vscode.window.showTextDocument(textDoc);
  }

  /** Loads the objects again, on request or after an action on them. The filters and the search stay. */
  private async refreshKeepingFilters() {
    this.cache.clear();

    // The filters are applied again by the tree, but the search holds on to its results
    const current = this.search;
    if (current) {
      try {
        const updated = await this.runSearch(current.schema, current.text);
        // It might have been cleared or replaced in the meantime
        if (this.search === current) {
          this.search = updated;
        }
      } catch (e: any) {
        vscode.window.showErrorMessage(e.message);
      }
    }

    this.refresh();
  }

  /** Starts over, without filters and search */
  clearCacheAndRefresh() {
    this.cache.clear();
    this.filters.clear();
    this.setSearch(undefined);
    this.refresh();
  }

  refresh(node?: TreeItem) {
    if (!node) {
      this.schemaNodes.clear();
    }
    this.emitter.fire(node);
  }

  private enableManageCommand(enabled: boolean) {
    vscode.commands.executeCommand(`setContext`, `vscode-db2i:manageSchemaBrowserEnabled`, enabled);
  }

  getPageSize() {
    return Number(Configuration.get(`pageSize`)) || 100;
  }

  async fetchData(schema: string, type: SQLType, addRows?: boolean) {
    const pageSize = this.getPageSize() + 1; //Get 1 extra item to see if we need to add a more button 
    const key = `${schema}-${type}`;
    let offset = 0;

    if (addRows || !this.cache.has(key)) {

      const items = this.cache.get(key);
      if (items) {
        items.pop(); //Remove more button
        offset = items.length;
      }

      const data = await Schemas.getObjects(schema, [type], {
        limit: pageSize,
        offset,
        sort: true,
        viewOperations: true
      });

      if (data.length > 0) {
        let more = false;
        if (data.length == pageSize) {
          more = true;
          data.pop(); //Remove the extra item
        }

        const items = data.map(item => new SQLObject(item));
        const treeItems = this.cache.get(key);
        if (treeItems) {
          treeItems.push(...items);
        } else {
          this.cache.set(key, items);
        }

        if (more && this.cache.has(key)) {
          this.cache.get(key)!.push(moreButton(schema, type));
        }
      } else {
        vscode.window.showInformationMessage(`No items to load.`);
      }
    }

    if (this.cache.has(key)) {
      return this.cache.get(key)!.slice(0);
    } else {
      return [];
    }
  }

  getTreeItem(element: vscode.TreeItem) {
    return element;
  }

  /** Called when hovering over an item without a tooltip, so what it shows is only read when needed */
  async resolveTreeItem(item: vscode.TreeItem, element: vscode.TreeItem): Promise<vscode.TreeItem> {
    if (element instanceof SQLObject) {
      try {
        const tooltip = await this.getLiveTooltip(element);
        if (tooltip) {
          // VS Code only asks once, until the element is refreshed. This does not read the tooltip again: the next hover does.
          setTimeout(() => this.refresh(element), TOOLTIP_EXPIRATION);

          // A copy, or the element would keep the tooltip for as long as it is cached
          return { ...item, tooltip };
        }
      } catch (e) {
        console.log(e);
      }
    }
    return item;
  }

  /** For the objects whose tooltip has information that changes while they are being used */
  private async getLiveTooltip(object: SQLObject): Promise<string | undefined> {
    if (object.type === `sequence`) {
      return getSequenceTooltip(object);
    }
    if (object.type === `variable`) {
      return getVariableTooltip(object);
    }
    if (object.type === `table` && object.tableType === `M`) {
      return getMaterializedTableTooltip({ schema: object.schema, table: object.name });
    }
  }

  /** Required by TreeView.reveal, which is only used on schemas and search results */
  getParent(element: vscode.TreeItem): vscode.TreeItem | undefined {
    if (element instanceof SQLObject) {
      return this.search?.groups.find(group => group.objects?.includes(element));
    }

    if (element instanceof SchemaItem) {
      return this.schemaNodes.get(element.schema);
    }
  }

  async getChildren(element?: Schema | SchemaItem | SQLObject) {
    const items: any[] = [];

    if (element) {

      const contextValue = element.contextValue;

      if (element instanceof Schema) {

        const filterValue = this.filters.get(element.schema);
        if (this.search?.schema === toSchemaName(element.schema)) {
          items.push(...this.search.groups);

        } else if (filterValue) {
          const validSchemaName = Statement.noQuotes(element.schema);
          const groups = getSchemaItems(element.schema);
          if (groups.length > 0) {
            const types = groups.map(group => group.contextValue as SQLType);
            const filteredObjects = await Schemas.getObjects(validSchemaName, types, { filter: filterValue, sort: true, viewOperations: true });
            items.push(...this.groupMatches(groups, filteredObjects, filterValue));
          }

        } else {
          // If no filter is provided, group objects by types
          items.push(...getSchemaItems(element.schema));
        }


      } else
        if (element instanceof SchemaItem) {
          items.push(...element.objects || await this.fetchData(element.schema, contextValue as SQLType, false));
        } else
          if (element instanceof SQLObject) {
            const type = element.type;

            if (type && type in Types) {
              items.push(...await Types[type as keyof typeof Types].getChildren(element.schema, element.uniqueName()));
            }
          }
    } else {
      const config = getInstance().getConnection().getConfig();
      if (config) {
        const schemas = config[`databaseBrowserList`] || [];
        this.schemaNodes.clear();
        schemas.sort((s1: string, s2: string) => s1.localeCompare(s2));

        for (const schema of schemas) {
          const node = new Schema(schema);
          this.updateNode(node);
          this.schemaNodes.set(toSchemaName(schema), node);
          items.push(node);
        }
      } else {
        items.push(new Schema(`No connection. Refresh when ready.`));
      }
    }

    return items;
  }
}

/** The catalog name of a schema, from the way it is written in the list of schemas */
function toSchemaName(schema: string) {
  return Statement.noQuotes(Statement.delimName(schema, true));
}

function updateSchemaNode(node: Schema, filterValue?: string, searchLabel?: string) {
  node.iconPath = new vscode.ThemeIcon(searchLabel ? `search` : filterValue ? `filter` : `database`);
  // Decides whether the button to clear the filter is shown
  node.contextValue = searchLabel || filterValue ? `schemaFiltered` : `schema`;
  node.description = searchLabel || (filterValue ? `(${filterValue})` : undefined);
}

interface ObjectSearch {
  /** Catalog name of the schema */
  schema: string;
  text: string;
  /** Shown next to the schema */
  label: string;
  /** Only the groups with matching objects */
  groups: SchemaItem[];
}

class Schema extends vscode.TreeItem {
  schema: string;
  constructor(name: string) {
    super(name, vscode.TreeItemCollapsibleState.Collapsed);

    this.schema = name;

    updateSchemaNode(this);
  }
}

class SchemaItem extends vscode.TreeItem {
  schema: string;
  /** Set for search results. Otherwise the objects are loaded when the group is expanded. */
  objects?: SQLObject[];
  constructor(name: string, type: string, schema: string, icon: string) {
    super(name, vscode.TreeItemCollapsibleState.Collapsed);

    this.contextValue = type;
    this.schema = toSchemaName(schema);
    if (icon) this.iconPath = new vscode.ThemeIcon(icon);
  }
}

class SQLObject extends vscode.TreeItem {
  readonly path: string;
  readonly schema: string;
  readonly name: string;
  readonly specificName: string;
  readonly type: string;
  readonly tableType: string;
  readonly constraintType: string;
  readonly system: {
    schema: string;
    name: string;
  }
  readonly basedOn: {
    schema: string;
    name: string;
  }

  constructor(item: BasicSQLObject) {
    const type = InternalTypes[item.type];
    super(Statement.prettyName(item.name), type && type in Types ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);

    this.contextValue = type;
    this.path = `${item.schema}.${item.name}`;
    this.schema = item.schema;
    this.name = item.name;
    this.specificName = item.specificName; // Only applies to routines
    this.system = item.system;
    this.basedOn = item.basedOn;
    this.type = type;
    this.tableType = item.tableType;
    this.constraintType = item.constraintType;
    this.description = item.text;
    // For functions and procedures, set a tooltip that includes the specific name
    if (Schemas.isRoutineType(this.type)) {
      this.tooltip = new vscode.MarkdownString(`${Statement.prettyName(item.name)} ${item.specificName ? `(*${Statement.prettyName(item.specificName)}*)` : ``}`); // Name (Specific name)
    }
    // A plain string would be taken as the path of an image
    const icon = itemIcons.get(type);
    this.iconPath = icon ? new ThemeIcon(icon) : undefined;

    if (type === `table` && item.tableType === `M`) {
      // Shows the actions to refresh a materialized query table
      this.contextValue = `tableMaterialized`;
    }

    if (type === `view` && item.operations) {
      // Decides which of the INSERT, UPDATE and DELETE statements can be generated
      this.contextValue = `view_${item.operations}`;
    }

    if (type === `constraint`) {
      const states = item.enabled === undefined ? [] : [item.enabled ? `enabled` : `disabled`, item.checkPending ? `check pending` : ``];
      this.tooltip = [
        `${Statement.prettyName(item.name)}${states.length ? ` (${states.filter(Boolean).join(`, `)})` : ``}`,
        item.constraintType,
        `${Statement.prettyName(item.basedOn.schema)}.${Statement.prettyName(item.basedOn.name)}`
      ].join(`\n`);

      if (item.enabled !== undefined) {
        // Decides which of the enable and disable actions is shown
        this.contextValue = item.enabled ? `constraintEnabled` : `constraintDisabled`;
        if (!item.enabled) {
          this.iconPath = new ThemeIcon(`unlock`, new vscode.ThemeColor(`disabledForeground`));
        } else if (item.checkPending) {
          this.iconPath = new ThemeIcon(`lock`, new vscode.ThemeColor(`list.warningForeground`));
        }
      }
    }

    if (type === `trigger` && item.enabled !== undefined) {
      const state = item.enabled ? `enabled` : `disabled`;
      // Decides which of the enable and disable actions is shown
      this.contextValue = item.enabled ? `triggerEnabled` : `triggerDisabled`;
      this.tooltip = `${Statement.prettyName(item.name)} (${state})\n${Statement.prettyName(item.basedOn.schema)}.${Statement.prettyName(item.basedOn.name)}`;
      if (!item.enabled) {
        this.iconPath = new ThemeIcon(`circle-slash`, new vscode.ThemeColor(`disabledForeground`));
      }
    }
  }

  /**
   * Returns the unique name to use to reference the object.
   * For most objects this just returns the name, but for routines, which can be overloaded, it returns the specific name.
   */
  uniqueName(): string {
    return Schemas.isRoutineType(this.type) ? this.specificName || this.name : this.name;
  }
}

/**
 * QuickPick item that represents a schema
 */
class SchemaQuickPickItem implements vscode.QuickPickItem {
  readonly label: string;
  readonly detail?: string;
  readonly description?: string;
  readonly iconPath: ThemeIcon;

  constructor(object: BasicSQLObject) {
    const name = Statement.delimName(object.name);
    const systemName = object.system.name;
    this.label = name;
    // If the name and system name are different, show the system name in the detail line
    if (name !== systemName) {
      this.detail = systemName;
    }
    this.description = object.text ? object.text : undefined;
    this.iconPath = new ThemeIcon(`database`);
  }
}


const getSchemaItems = (schema: string) => {
  const items = [
    //new SchemaItem(`All Database Objects`, `all`, schema),
    new SchemaItem(`Aliases`, `aliases`, schema, `symbol-reference`),
    new SchemaItem(`Column Masks`, `masks`, schema, `layout-centered`),
    new SchemaItem(`Constraints`, `constraints`, schema, `group-by-ref-type`),
    new SchemaItem(`Functions`, `functions`, schema, `symbol-function`),
    new SchemaItem(`Global Variables`, `variables`, schema, `symbol-variable`),
    new SchemaItem(`Indexes`, `indexes`, schema, `tag`),
    new SchemaItem(`Journal Receivers`, `receivers`, schema, `briefcase`),
    new SchemaItem(`Journals`, `journals`, schema, `book`),
    new SchemaItem(`Logicals`, `logicals`, schema, `telescope`),
    new SchemaItem(`Procedures`, `procedures`, schema, `gear`),
    new SchemaItem(`Row Permissions`, `permissions`, schema, `gist-secret`),
    new SchemaItem(`Sequences`, `sequences`, schema, `surround-with`),
    new SchemaItem(`SQL Packages`, `packages`, schema, `archive`),
    new SchemaItem(`Tables`, `tables`, schema, `menu`),
    new SchemaItem(`Triggers`, `triggers`, schema, `symbol-event`),
    new SchemaItem(`Types`, `types`, schema, `symbol-type-parameter`),
    new SchemaItem(`Views`, `views`, schema, `symbol-interface`)
  ];

  const databaseObjectTypes = Configuration.get<Record<string, boolean>>(`schemaBrowser.databaseObjectTypes`);
  return databaseObjectTypes ? items.filter(item => item.label && databaseObjectTypes[item.label.toString()]) : items;
}

const moreButton = (schema: string, type: SQLType) => {
  const item = new vscode.TreeItem(`More...`, vscode.TreeItemCollapsibleState.None);
  item.iconPath = new vscode.ThemeIcon(`add`);
  item.command = {
    command: `vscode-db2i.loadMoreItems`,
    title: `Load more`,
    // @ts-ignore
    arguments: [schema, type]
  };

  return item;
}
