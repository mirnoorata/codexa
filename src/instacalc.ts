// Replaced at bundle time only. The npm CLI never loads a native module
// from a project it is indexing.
export interface Instacalc {
  similarity(query: Float64Array, document: Float64Array): number;
  normalize(value: string): string;
  score(value: string, normalizedQuery: string, terms: string): number;
  bm25(tf: number, df: number, docs: number, length: number, avg: number): number;
  reciprocal(weight: number, position: number): number;
}

export const instacalc: Instacalc | undefined = undefined;
export const standalonePath: string | undefined = undefined;
export const compilerLibraries: Readonly<Record<string, string>> | undefined = undefined;
