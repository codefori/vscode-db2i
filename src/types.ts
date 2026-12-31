// https://www.ibm.com/docs/en/i/7.4?topic=views-syscolumns2
export interface TableColumn {
  TABLE_SCHEMA: string,
  TABLE_NAME: string,
  COLUMN_NAME: string,
  SYSTEM_COLUMN_NAME: string,
  CONSTRAINT_NAME?: string,
  DATA_TYPE: string,
  CHARACTER_MAXIMUM_LENGTH?: number,
  NUMERIC_SCALE?: number,
  NUMERIC_PRECISION?: number,
  IS_NULLABLE: "Y" | "N",
  HAS_DEFAULT: string,
  COLUMN_DEFAULT?: string,
  COLUMN_TEXT: string,
  IS_IDENTITY: "YES" | "NO",
}

// https://www.ibm.com/docs/en/i/7.4?topic=views-sysparms
export interface SQLParm {
  SPECIFIC_SCHEMA: string,
  SPECIFIC_NAME: string,
  PARAMETER_NAME: string,
  PARAMETER_MODE: "IN" | "OUT" | "INOUT",
  DATA_TYPE: string,
  CHARACTER_MAXIMUM_LENGTH?: number,
  NUMERIC_SCALE?: number,
  NUMERIC_PRECISION?: number,
  IS_NULLABLE: "YES" | "NO",
  DEFAULT?: string,
  LONG_COMMENT?: string,
  ORDINAL_POSITION: number,
  ROW_TYPE: "P" | "R",
}

export interface ResolvedSqlObject {
  schema: string;
  name: string;
  sqlType: string;
}

export interface BasicSQLObject {
  type: string;
  tableType: string;
  constraintType: string;
  schema: string;
  name: string;
  specificName: string;
  text: string;
  system: {
    schema: string;
    name: string;
  }
  basedOn: {
    schema: string;
    name: string;
  }
  /** Only applies to triggers, foreign keys and check constraints */
  enabled?: boolean;
  /** Only applies to enabled constraints: whether there are rows which might not respect it */
  checkPending?: boolean;
  /** Only applies to views, when requested: the initials of INSERT, UPDATE and DELETE, if accepted */
  operations?: string;
}

export interface CPYFOptions {
  toLib: string;
  toFile: string;
  fromMbr: string;
  toMbr: string;
  mbrOpt: string;
  crtFile: string;
  outFmt: string
}

export interface VisualExplainData {
  IFA_ARWVAL: number
  IFA_CHROUT: string
  IFA_COLHDG: string
  IFA_COLTYP: number
  IFA_CTXORD: number
  IFA_CTXTYP: number
  IFA_DBLBYT: string
  IFA_DEBUG: number
  IFA_DESCR: number
  IFA_FLYORD: number
  IFA_FMTVAL: number
  IFA_FUT2: number
  IFA_FUT3: number
  IFA_FUT8: number
  IFA_FUT9: number
  IFA_HEXOUT: string
  IFA_ICON: number
  IFA_IFLAG: string
  IFA_NUMOUT: number
  IFA_TYPOUT: string
}