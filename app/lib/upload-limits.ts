export const BANK_STATEMENT_MAX_FILE_BYTES = 15 * 1024 * 1024;
export const BANK_STATEMENT_MAX_REQUEST_BYTES = 16 * 1024 * 1024;
export const FISCAL_DOCUMENT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const FISCAL_DOCUMENT_MAX_REQUEST_BYTES = 12 * 1024 * 1024;

export const uploadLimitMb = (bytes: number) => `${Math.floor(bytes / (1024 * 1024))} MB`;
export const uploadWithinLimit = (size: number, limit: number) => Number.isFinite(size) && size >= 0 && size <= limit;
