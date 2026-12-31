
import path from "path";
import { getInstance } from "../base";
import { JobManager } from "../config";
import { BasicSQLObject, ResolvedSqlObject } from "../types";
import { ConstraintDetails } from "./constraint";
import { BasicColumnType,getFilterClause, PartStatementInfo } from "./filter";
import { SequenceDetails } from "./sequence";
import Statement from "./statement";
import { VariableDetails } from "./variable";

export type SQLType = "schemas" | "tables" | "views" | "aliases" | "masks" | "constraints" | "functions" | "variables" | "indexes" | "procedures" | "receivers" | "journals" | "permissions" | "sequences" | "packages" | "triggers" | "types" | "logicals";
/** `viewOperations` also finds out which views accept INSERT, UPDATE and DELETE, which takes additional lookups */
export type PageData = { filter?: string, offset?: number, limit?: number, sort?: boolean, viewOperations?: boolean };

/**
 * The initials of the operations a view of SYSTABLES T accepts, which can be repeated.
 * They come from the view itself, or from its INSTEAD OF triggers.
 */
const VIEW_OPERATIONS = [
  `coalesce((select`,
  `case when V.IS_INSERTABLE_INTO = 'YES' then 'I' else '' end concat`,
  `case when V.IS_UPDATABLE = 'Y' then 'U' else '' end concat`,
  `case when V.IS_DELETABLE = 'Y' then 'D' else '' end`,
  `from QSYS2.SYSVIEWS V where V.TABLE_SCHEMA = T.TABLE_SCHEMA and V.TABLE_NAME = T.TABLE_NAME), '') concat`,
  `coalesce((select`,
  `coalesce(max(case when G.EVENT_MANIPULATION in ('INSERT', 'MULTI') then 'I' end), '') concat`,
  `coalesce(max(case when G.EVENT_MANIPULATION in ('UPDATE', 'MULTI') then 'U' end), '') concat`,
  `coalesce(max(case when G.EVENT_MANIPULATION in ('DELETE', 'MULTI') then 'D' end), '')`,
  `from QSYS2.SYSTRIGGERS G where G.EVENT_OBJECT_SCHEMA = T.TABLE_SCHEMA and G.EVENT_OBJECT_TABLE = T.TABLE_NAME and G.ACTION_TIMING = 'INSTEAD'), '')`,
].join(` `);

/**
 * Y or N for enabled and disabled, and P for enabled but in check pending: there are rows which might not respect it.
 * Empty when it cannot be changed: primary and unique keys, or foreign keys without their parent table.
 */
const CONSTRAINT_STATE = `case when CONSTRAINT_TYPE not in ('FOREIGN KEY', 'CHECK') then '' when CHECK_PENDING = 'YES' then 'P' when ENABLED = 'YES' then 'Y' when ENABLED = 'NO' then 'N' else '' end`;

const typeMap = {
  'tables': [`T`, `P`, `M`],
  'views': [`V`],
  'aliases': [`A`],
  'logicals': [`L`],
};

export const AllSQLTypes: SQLType[] = ["tables", "views", "aliases", "masks", "constraints", "functions", "variables", "indexes", "procedures", "receivers", "journals", "permissions", "sequences", "packages", "triggers", "types", "logicals"];

export const InternalTypes: { [t: string]: string } = {
  "tables": `table`,
  "views": `view`,
  "aliases": `alias`,
  "masks": `mask`,
  "constraints": `constraint`,
  "functions": `function`,
  "variables": `variable`,
  "indexes": `index`,
  "procedures": `procedure`,
  "receivers": `receiver`,
  "journals": `journal`,
  "permissions": `permission`,
  "sequences": `sequence`,
  "packages": `package`,
  "triggers": `trigger`,
  "types": `type`,
  "logicals": `logical`
}

export interface ObjectReference { name: string, schema?: string };

const BASE_RESOLVE_SELECT = [
  `select `,
  `OBJLONGNAME as name, `,
  `OBJLONGSCHEMA as schema, `,
  `case `,
  `  when objtype = '*LIB' then 'SCHEMA'`,
  `  else SQL_OBJECT_TYPE`,
  `end as sqlType`,
].join(` `);


export default class Schemas {
  private static ReferenceCache: Map<string, ResolvedSqlObject> = new Map<string, ResolvedSqlObject>();

  private static buildReferenceCacheKey(obj: ObjectReference): string {
    return `${obj.schema}.${obj.name}`;
  }


  static storeCachedReference(obj: ObjectReference, resolvedTo: ResolvedSqlObject): void {
    if (obj.name && obj.schema) {
      const key = Schemas.buildReferenceCacheKey(obj);
      this.ReferenceCache.set(key, resolvedTo);
    }
  }

  static getCachedReference(obj: ObjectReference): ResolvedSqlObject | undefined {
    if (obj.name && obj.schema) {
      const key = Schemas.buildReferenceCacheKey(obj);
      return this.ReferenceCache.get(key);
    }
    return undefined;
  }

  /**
   * Resolves to the following SQL types: SCHEMA, TABLE, VIEW, ALIAS, INDEX, FUNCTION and PROCEDURE
   */
  static async resolveObjects(
    sqlObjects: ObjectReference[],
    ignoreSystemTypes: string[] = []
  ): Promise<ResolvedSqlObject[]> {
    let statements: string[] = [];
    let parameters: BasicColumnType[] = [];
    let resolvedObjects: ResolvedSqlObject[] = [];

    // We need to remove any duplicates from the list of objects to resolve
    sqlObjects = sqlObjects.filter(o => sqlObjects.indexOf(o) === sqlObjects.findIndex(obj => obj.name === o.name && obj.schema === o.schema));

    // First, we use OBJECT_STATISTICS to resolve the object based on the library list.
    // But, if the object is qualified with a schema, we need to use that schema to get the correct object.

    let ignoreClause = ``;
    if (ignoreSystemTypes.length > 0) {
      ignoreSystemTypes = ignoreSystemTypes.map(i => i.toUpperCase());
      ignoreClause = `where objtype not in (${ignoreSystemTypes.map((i) => `?`).join(`, `)})`;
    }

    for (const obj of sqlObjects) {
      const cached = this.getCachedReference(obj);
      if (cached) {
        resolvedObjects.push(cached);
        continue;
      }

      if (obj.schema) {
        statements.push(
          `${BASE_RESOLVE_SELECT} from table(qsys2.object_statistics(?, '*ALL', object_name => ?)) ${ignoreClause}`
        );
        parameters.push(obj.schema, obj.name, ...ignoreSystemTypes);
      } else {
        statements.push(
          `${BASE_RESOLVE_SELECT} from table(qsys2.object_statistics('*LIBL', '*ALL', object_name => ?)) ${ignoreClause}`
        );
        parameters.push(obj.name, ...ignoreSystemTypes);
      }
    }

    // We have to do a little bit more logic for routines, because they are not included properly in OBJECT_STATISTICS.
    // So we do a join against the library list view and SYSROUTINES (which has a list of all routines in a given schema)
    // to get the correct schema and name.
    const unqualified = sqlObjects
      .filter((obj) => !obj.schema)
      .map((obj) => obj.name);
    const qualified = sqlObjects.filter((obj) => obj.schema);

    if (qualified.length && unqualified.length) {
      let baseStatement = [
        `select s.routine_name as name, l.schema_name as schema, s.ROUTINE_TYPE as sqlType`,
        `from qsys2.library_list_info as l`,
        `right join qsys2.sysroutines as s on l.schema_name = s.routine_schema`,
        `where `,
        `  l.schema_name is not null`,
      ].join(` `);

      if (unqualified.length > 0) {
        baseStatement += ` and s.routine_name in (${unqualified.map(() => `?`).join(`, `)})`;
        parameters.push(...unqualified);
      }

      if (qualified.length > 0) {
        const qualifiedClause = qualified
          .map((obj) => `(s.routine_name = ? AND s.routine_schema = ?)`)
          .join(` OR `);
        baseStatement += ` and (${qualifiedClause})`;
        parameters.push(...qualified.flatMap((obj) => [obj.name, obj.schema || '']));
      }

      statements.push(baseStatement);
    }

    if (statements.length === 0) {
      return resolvedObjects;
    }

    const query = `${statements.join(" UNION ALL ")}`;

    try {
      const objects: any[] = await JobManager.runSQL(query, { parameters });

      resolvedObjects.push(
        ...objects
          .map((object) => ({
            name: object.NAME,
            schema: object.SCHEMA,
            sqlType: object.SQLTYPE,
          }))
          .filter((o) => o.sqlType)
      );

      // add reslved objects to to ReferenceCache
      resolvedObjects.forEach((obj) => {
        this.storeCachedReference(obj, obj);
      });

      return resolvedObjects;
    } catch (e) {
      console.warn(`Error resolving objects: ${JSON.stringify(sqlObjects)}`);
      console.warn(e);
      return [];
    }
  }

  static async getRelatedObjects(
    object: ResolvedSqlObject
  ): Promise<ResolvedSqlObject[]> {
    const sql = [
      `with refs as (`,
      `  SELECT `,
      `    schema_name as schema, `,
      `    sql_name as name, `,
      `    case when sql_object_type = 'FOREIGN KEY' then 'TABLE' else sql_object_type end as type`,
      `  FROM TABLE(SYSTOOLS.RELATED_OBJECTS(?, ?))`,
      `)`,
      `select * from refs `,
      `where type in ('TABLE', 'FUNCTION', 'PROCEDURE')`,
    ].join(` `);

    const related: any[] = await JobManager.runSQL(sql, {
      parameters: [object.schema, object.name],
    });
    return related.map((item) => ({
      name: item.NAME,
      schema: item.SCHEMA,
      sqlType: item.TYPE,
    }));
  }

  /**
   * @param schema Not user input
   */
  static async getObjects(
    schema: string,
    types: SQLType[],
    details: PageData = {}
  ): Promise<BasicSQLObject[]> {
    const selects: string[] = [];
    let parameters: (string | number)[] = [];
    let filter: PartStatementInfo;

    // If there are multiple types, we build a union. It's important that the ordering of the columns in the selects are consistant:
    // OBJ_TYPE, TABLE_TYPE, CONSTRAINT_TYPE, NAME, TEXT, SYS_NAME, SYS_SCHEMA, SPECNAME, BASE_SCHEMA, BASE_OBJ, ENABLED, DML

    for (const type of types) {
      switch (type) {
        case `schemas`:
          selects.push(
            [
              ``,
              `SELECT '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, OBJLONGNAME AS NAME, '' as TEXT, OBJNAME AS SYS_NAME, '' as SYS_SCHEMA, '' as SPECNAME, '' as BASE_SCHEMA, '' as BASE_OBJ, '' as ENABLED, '' as DML`,
              `FROM TABLE(QSYS2.OBJECT_STATISTICS('*ALLSIMPLE', 'LIB')) Z`,
              details.filter
                ? `where UPPER(OBJLONGNAME) = ? or UPPER(OBJNAME) = ?`
                : ``,
            ].join(` `)
          );

          if (details.filter) {
            parameters.push(details.filter, details.filter);
          }
          break;

        case `tables`:
        case `views`:
        case `aliases`:
        case `logicals`:
          filter = getFilterClause(`TABLE_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, TABLE_TYPE as TABLE_TYPE, '' as CONSTRAINT_TYPE, TABLE_NAME as NAME, TABLE_TEXT as TEXT, SYSTEM_TABLE_NAME as SYS_NAME, SYSTEM_TABLE_SCHEMA as SYS_SCHEMA, '' as SPECNAME, BASE_TABLE_SCHEMA as BASE_SCHEMA, BASE_TABLE_NAME as BASE_OBJ, '' as ENABLED, ${type === `views` && details.viewOperations ? VIEW_OPERATIONS : `''`} as DML`,
              `from QSYS2.SYSTABLES T`,
              `where TABLE_SCHEMA = ? and TABLE_TYPE in (${typeMap[type]
                .map((item) => `'${item}'`)
                .join(`, `)}) ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case "masks":
          filter = getFilterClause(`NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, NAME as NAME, COALESCE(LABEL, '') as TEXT, '' as SYS_NAME, '' as SYS_SCHEMA, '' as SPECNAME, TABLE_SCHEMA as BASE_SCHEMA, TABLE_NAME as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.SYSCONTROLS`,
              `where SCHEMA = ? AND CONTROL_TYPE = 'M' ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case `constraints`:
          filter = getFilterClause(`CONSTRAINT_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, CONSTRAINT_TYPE as CONSTRAINT_TYPE, CONSTRAINT_NAME as NAME, CONSTRAINT_TEXT as TEXT, '' as SYS_NAME, '' as SYS_SCHEMA, '' as SPECNAME, TABLE_SCHEMA as BASE_SCHEMA, TABLE_NAME as BASE_OBJ, ${CONSTRAINT_STATE} as ENABLED, '' as DML`,
              `from QSYS2.SYSCST`,
              `where CONSTRAINT_SCHEMA = ? ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case `functions`:
          filter = getFilterClause(`ROUTINE_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, ROUTINE_NAME as NAME, coalesce(ROUTINE_TEXT, LONG_COMMENT) as TEXT, '' as SYS_NAME, '' as SYS_SCHEMA, SPECIFIC_NAME as SPECNAME, '' as BASE_SCHEMA, '' as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.SYSFUNCS`,
              `where ROUTINE_SCHEMA = ? ${filter.clause} and FUNCTION_ORIGIN in ('E','U')`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case `variables`:
          filter = getFilterClause(`VARIABLE_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, VARIABLE_NAME as NAME, VARIABLE_TEXT as TEXT, SYSTEM_VAR_NAME as SYS_NAME, SYSTEM_VAR_SCHEMA as SYS_SCHEMA, '' as SPECNAME, '' as BASE_SCHEMA, '' as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.SYSVARIABLES`,
              `where VARIABLE_SCHEMA = ? ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case `indexes`:
          filter = getFilterClause(`INDEX_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, INDEX_NAME as NAME, INDEX_TEXT as TEXT, SYSTEM_INDEX_NAME as SYS_NAME, SYSTEM_INDEX_SCHEMA as SYS_SCHEMA, '' as SPECNAME, TABLE_SCHEMA as BASE_SCHEMA, TABLE_NAME as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.SYSINDEXES`,
              `where INDEX_SCHEMA = ? ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case `procedures`:
          filter = getFilterClause(`ROUTINE_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, ROUTINE_NAME as NAME, ROUTINE_TEXT as TEXT, '' as SYS_NAME, '' as SYS_SCHEMA, SPECIFIC_NAME as SPECNAME, '' as BASE_SCHEMA, '' as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.SYSPROCS`,
              `where ROUTINE_SCHEMA = ? ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case "receivers":
          filter = getFilterClause(`JOURNAL_RECEIVER_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, JOURNAL_RECEIVER_NAME as NAME, DESCRIPTIVE_TEXT as TEXT, '' as SYS_NAME, '' as SYS_SCHEMA, '' as SPECNAME, JOURNAL_LIBRARY as BASE_SCHEMA, JOURNAL_NAME as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.JOURNAL_RECEIVER_INFO`,
              `where JOURNAL_RECEIVER_LIBRARY = ? ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case "journals":
          filter = getFilterClause(`JOURNAL_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, JOURNAL_NAME as NAME, JOURNAL_TEXT as TEXT, '' as SYS_NAME, '' as SYS_SCHEMA, '' as SPECNAME, JOURNAL_LIBRARY as BASE_SCHEMA, ATTACHED_JOURNAL_RECEIVER_NAME as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.JOURNAL_INFO`,
              `where JOURNAL_LIBRARY = ? ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case "permissions":
          filter = getFilterClause(`NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, NAME as NAME, COALESCE(LABEL, '') as TEXT, '' as SYS_NAME, '' as SYS_SCHEMA, '' as SPECNAME, TABLE_SCHEMA as BASE_SCHEMA, TABLE_NAME as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.SYSCONTROLS`,
              `where SCHEMA = ? and CONTROL_TYPE = 'R' ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case `sequences`:
          filter = getFilterClause(`SEQUENCE_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, SEQUENCE_NAME as NAME, SEQUENCE_TEXT as TEXT, SYSTEM_SEQ_NAME as SYS_NAME, SYSTEM_SEQ_SCHEMA as SYS_SCHEMA, '' as SPECNAME, '' as BASE_SCHEMA, '' as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.SYSSEQUENCES`,
              `where SEQUENCE_SCHEMA = ? ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case "packages":
          filter = getFilterClause(`PACKAGE_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, PACKAGE_NAME as NAME, PACKAGE_TEXT as TEXT, SYSTEM_PACKAGE_NAME as SYS_NAME, SYSTEM_PACKAGE_SCHEMA as SYS_SCHEMA, '' as SPECNAME, PACKAGE_SCHEMA as BASE_SCHEMA, PROGRAM_NAME as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.SYSPACKAGE`,
              `where PACKAGE_SCHEMA = ? ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case `triggers`:
          filter = getFilterClause(`TRIGGER_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, TRIGGER_NAME as NAME, TRIGGER_TEXT as TEXT, '' as SYS_NAME, '' as SYS_SCHEMA, '' as SPECNAME, EVENT_OBJECT_SCHEMA as BASE_SCHEMA, EVENT_OBJECT_TABLE as BASE_OBJ, ENABLED as ENABLED, '' as DML`,
              `from QSYS2.SYSTRIGGERS`,
              `where TRIGGER_SCHEMA = ? ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;

        case `types`:
          filter = getFilterClause(`USER_DEFINED_TYPE_NAME`, details.filter);
          selects.push(
            [
              `select '${type}' as OBJ_TYPE, '' as TABLE_TYPE, '' as CONSTRAINT_TYPE, USER_DEFINED_TYPE_NAME as NAME, TYPE_TEXT as TEXT, SYSTEM_TYPE_NAME as SYS_NAME, SYSTEM_TYPE_SCHEMA as SYS_SCHEMA, '' as SPECNAME, '' as BASE_SCHEMA, '' as BASE_OBJ, '' as ENABLED, '' as DML`,
              `from QSYS2.SYSTYPES`,
              `where USER_DEFINED_TYPE_SCHEMA = ? ${filter.clause}`,
            ].join(` `)
          );

          parameters.push(schema, ...filter.parameters);
          break;
      }
    }

    let query: string;

    if (details.sort) {
      query = `with results as (${selects.join(
        " UNION ALL "
      )}) select * from results Order by QSYS2.DELIMIT_NAME(NAME) asc`;
    } else {
      query = selects.join(` UNION ALL `);
    }

    const objects: any[] = await JobManager.runSQL(
      [
        query,
        `${details.limit ? `limit ${details.limit}` : ``} ${details.offset ? `offset ${details.offset}` : ``
        }`,
      ].join(` `),
      {
        parameters,
      }
    );

    return objects.map((object) => ({
      type: object.OBJ_TYPE,
      tableType: object.TABLE_TYPE,
      constraintType: object.CONSTRAINT_TYPE,
      schema,
      name: object.NAME || object.SYS_NAME || undefined,
      specificName: object.SPECNAME || undefined,
      text: object.TEXT || undefined,
      system: {
        schema: object.SYS_SCHEMA || undefined,
        name: object.SYS_NAME || undefined,
      },
      basedOn: {
        schema: object.BASE_SCHEMA || undefined,
        name: object.BASE_OBJ || undefined,
      },
      enabled: object.ENABLED ? [`Y`, `P`].includes(object.ENABLED) : undefined,
      checkPending: object.ENABLED === `P`,
      operations: object.DML ? [`I`, `U`, `D`].filter(operation => object.DML.includes(operation)).join(``) : undefined,
    }));
  }

  /**
   * @param schema Not user input
   * @param object Not user input
   * @param internalType The type of object
   * @param isBasic Whether to generate basic SQL (deprecated, use inlineConstraints instead)
   * @param inlineConstraints Whether to include constraints inline in CREATE statement (true) or as separate ALTER statements (false)
   */
  static async generateSQL(schema: string, object: string, internalType: string, isBasic?: boolean, inlineConstraints?: boolean): Promise<string> {
    const instance = getInstance();
    const connection = instance.getConnection();

    const result = await connection.withTempDirectory<string>(async (tempDir) => {
      const tempFilePath = path.posix.join(tempDir, `generatedSql.sql`);

      let options = [
        `DATABASE_OBJECT_NAME => ?`,
        `DATABASE_OBJECT_LIBRARY_NAME => ?`,
        `DATABASE_OBJECT_TYPE => ?`,
        `DATABASE_SOURCE_FILE_NAME => '*STMF'`,
        `STATEMENT_FORMATTING_OPTION => '1'`,
        `SOURCE_STREAM_FILE => '${tempFilePath}'`,
        `SOURCE_STREAM_FILE_END_OF_LINE => 'LF'`,
        `SOURCE_STREAM_FILE_CCSID => 1208`
      ];

      if (isBasic) {
        options.push(
          `CREATE_OR_REPLACE_OPTION => '0'`,
          `PRIVILEGES_OPTION => '0'`,
          `COMMENT_OPTION => '0'`,
          `LABEL_OPTION => '0'`,
          `HEADER_OPTION => '0'`,
          `TRIGGER_OPTION => '0'`,
          `CONSTRAINT_OPTION => '0'`,
          `MASK_AND_PERMISSION_OPTION => '0'`,
        );
      } else if (inlineConstraints !== undefined) {
        // Handle the new inlineConstraints parameter (only when not using isBasic)
        // 0 = No constraints, 1 = Separate ALTER statements (default), 2 = Inline in CREATE TABLE
        if (inlineConstraints) {
          // Generate with inline constraints (constraints in CREATE TABLE statement)
          options.push(`CONSTRAINT_OPTION => '2'`);
        } else {
          // Generate with separate ALTER statements for constraints (default behavior)
          options.push(`CONSTRAINT_OPTION => '1'`);
        }
      }

      await JobManager.runSQL<{ SRCDTA: string }>([
        `CALL QSYS2.GENERATE_SQL( ${options.join(`, `)} )`,
      ].join(` `), { parameters: [Statement.escapeString(object), Statement.escapeString(schema), internalType] });

      // TODO: eventually .content -> .getContent(), it's not available yet
      const contents = (
        await connection.content.downloadStreamfileRaw(tempFilePath)
      ).toString();
      // Replace TAB characters with spaces
      return contents.replace(/\t/g, '  ');
    }
    );

    return result;
  }

  static async deleteObject(
    schema: string,
    name: string,
    type: string,
    table?: string,
    constraintType?: string
  ): Promise<void> {
    schema = Statement.delimName(schema);
    name = Statement.delimName(name);
    const query = type === 'constraint' ?
      `ALTER TABLE ${schema}.${table} DROP ${constraintType === 'PRIMARY KEY' ? constraintType : `${constraintType} ${schema}.${name}`}` :
      `DROP ${(this.isRoutineType(type) ? "SPECIFIC " : "") + type} IF EXISTS ${schema}.${name}`;
    await getInstance().getContent().runSQL(query);
  }

  /** Works for both SQL and native triggers */
  static getTriggerStateStatement(schema: string, name: string, enabled: boolean): string {
    return `ALTER TRIGGER ${Statement.delimName(schema)}.${Statement.delimName(name)} ${enabled ? `ENABLE` : `DISABLE`}`;
  }

  static async setTriggerEnabled(schema: string, name: string, enabled: boolean): Promise<void> {
    await getInstance().getContent().runSQL(this.getTriggerStateStatement(schema, name, enabled));
  }

  static async getConstraintDetails(schema: string, name: string): Promise<ConstraintDetails | undefined> {
    const [row] = await JobManager.runSQL<any>(
      `select SYSTEM_TABLE_SCHEMA, SYSTEM_TABLE_NAME, CHECK_PENDING from QSYS2.SYSCST where CONSTRAINT_SCHEMA = ? and CONSTRAINT_NAME = ?`,
      { parameters: [schema, name] }
    );

    return row ? {
      name,
      systemTableSchema: row.SYSTEM_TABLE_SCHEMA.trim(),
      systemTableName: row.SYSTEM_TABLE_NAME.trim(),
      checkPending: row.CHECK_PENDING === `YES`,
    } : undefined;
  }

  /** Only reads the catalog, so no value of the sequence is used */
  static async getSequenceDetails(schema: string, name: string): Promise<SequenceDetails | undefined> {
    const [row] = await JobManager.runSQL<any>([
      `select varchar("START") as START_VALUE, varchar("INCREMENT") as INCREMENT_VALUE,`,
      `varchar(MINIMUM_VALUE) as MIN_VALUE, varchar(MAXIMUM_VALUE) as MAX_VALUE,`,
      `CYCLE_OPTION as CYCLES, "CACHE" as CACHE_SIZE, varchar(MAXASSIGNEDVAL) as LAST_RESERVED`,
      `from QSYS2.SYSSEQUENCES where SEQUENCE_SCHEMA = ? and SEQUENCE_NAME = ?`,
    ].join(` `), { parameters: [schema, name] });

    return row ? {
      start: row.START_VALUE,
      increment: row.INCREMENT_VALUE,
      minimum: row.MIN_VALUE,
      maximum: row.MAX_VALUE,
      cycle: row.CYCLES === `YES`,
      cache: Number(row.CACHE_SIZE),
      lastReserved: row.LAST_RESERVED ?? undefined,
    } : undefined;
  }

  /** Only reads the catalog, so the default of the variable is not evaluated */
  static async getVariableDetails(schema: string, name: string): Promise<VariableDetails | undefined> {
    const [row] = await JobManager.runSQL<any>([
      `select DATA_TYPE, "LENGTH" as TYPE_LENGTH, NUMERIC_SCALE, DATETIME_PRECISION, READONLY,`,
      `USER_DEFINED_TYPE_SCHEMA as UDT_SCHEMA, USER_DEFINED_TYPE_NAME as UDT_NAME,`,
      `cast("DEFAULT" as varchar(4000)) as DEFAULT_EXPRESSION`,
      `from QSYS2.SYSVARIABLES where VARIABLE_SCHEMA = ? and VARIABLE_NAME = ?`,
    ].join(` `), { parameters: [schema, name] });

    return row ? {
      dataType: row.DATA_TYPE,
      length: Number(row.TYPE_LENGTH),
      scale: row.NUMERIC_SCALE ?? undefined,
      timestampPrecision: row.DATETIME_PRECISION ?? undefined,
      distinctType: row.UDT_NAME ? `${Statement.delimName(row.UDT_SCHEMA)}.${Statement.delimName(row.UDT_NAME)}` : undefined,
      defaultExpression: row.DEFAULT_EXPRESSION?.trim() || undefined,
      readOnly: row.READONLY === `S`,
    } : undefined;
  }

  static async renameObject(
    schema: string,
    oldName: string,
    newName: string,
    type: string
  ): Promise<void> {
    const query = `RENAME ${type === "view" ? "table" : type
      } ${Statement.delimName(schema)}.${Statement.delimName(oldName)} TO ${Statement.delimName(newName)}`;
    await getInstance().getContent().runSQL(query);
  }

  static isRoutineType(type: string): boolean {
    return type === `function` || type === `procedure`;
  }

  static clearAdvisedIndexes(schema: string, name?: string) {
    let query = `DELETE FROM QSYS2.SYSIXADV WHERE TABLE_SCHEMA = '${Statement.escapeString(schema)}'`;

    if (name) {
      query += `and TABLE_NAME = '${Statement.escapeString(name)}'`;
    }

    return getInstance().getContent().runSQL(query);
  }
}