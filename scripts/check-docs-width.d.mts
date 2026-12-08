export interface DocsWidthViolation {
  file: string;
  line: number;
  length: number;
  max: number;
}

export const MAX_PROSE_WIDTH: number;
export const docsWidthViolations: (file: string, content: string) => DocsWidthViolation[];
export const formatDocsWidthViolation: (violation: DocsWidthViolation) => string;
