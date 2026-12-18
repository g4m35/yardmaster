interface CostBucket { runs: number; usd: number }

export interface UsageCoverage {
  runs: number;
  /** Mixed runs have one stored total. Their reported and estimated parts cannot be recovered. */
  cost: { reported: CostBucket; estimated: CostBucket; mixed: CostBucket; local: CostBucket; unknown: CostBucket };
  /** Zero is also the storage default for missing counts. Only positive counts prove coverage. */
  tokens: { withInput: number; withOutput: number; withBoth: number };
  unfinished: number;
  /** Completions missing an implementation run or with work outside this window. */
  incompleteTasks: number;
}
