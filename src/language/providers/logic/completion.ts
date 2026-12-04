import { CompletionItemKind, CompletionItem, SnippetString } from "vscode";
import { SQLParm, TableColumn } from "../../../types";

export function createCompletionItem(
  name: string,
  kind: CompletionItemKind,
  detail?: string,
  documentation?: string,
  sortText?: string
): CompletionItem {
  const item = new CompletionItem(name, kind);
  item.detail = detail;
  item.documentation = documentation;
  item.sortText = sortText;
  return item;
}

// Inserts `name()` with the cursor between the parentheses and opens parameter hints
export function withParentheses(item: CompletionItem): CompletionItem {
  const name = typeof item.label === `string` ? item.label : item.label.label;
  item.insertText = new SnippetString(`${name.replace(/[$}\\]/g, `\\$&`)}($0)`);
  item.command = { title: `Trigger parameter hints`, command: `editor.action.triggerParameterHints` };
  return item;
}

export function getParmAttributes(parm: SQLParm): string {
  const lines: string[] = [
    `Type: ${prepareParamType(parm)}`,
    `Default: ${parm.DEFAULT || `-`}`,
    `Pass: ${parm.PARAMETER_MODE}`,
  ];
  return lines.join(`\n `);
}

export function prepareParamType(param: TableColumn | SQLParm): string {
  let baseType = param.DATA_TYPE.toLowerCase();

  if (param.CHARACTER_MAXIMUM_LENGTH) {
    baseType += `(${param.CHARACTER_MAXIMUM_LENGTH})`;
  }

  if (param.NUMERIC_PRECISION !== null && param.NUMERIC_SCALE !== null) {
    baseType += `(${param.NUMERIC_PRECISION}, ${param.NUMERIC_SCALE})`;
  }

  const usefulNull = 'COLUMN_NAME' in param || ('ROW_TYPE' in param && param.ROW_TYPE === 'R');

  if (usefulNull && [`Y`, `YES`].includes(param.IS_NULLABLE)) {
    baseType += ` nullable`;
  };

  return baseType;
}
