export interface DisplayTable {
  title?: string;
  columns: string[];
  rows: (string | number | boolean | null)[][];
}

export const displayTableFilename: string;
export const maxDisplayTableBytes: number;
export function isDisplayTables(value: unknown): value is DisplayTable[];
export function parseDisplayTableRecords(bytes: Uint8Array): DisplayTable[] | undefined;
