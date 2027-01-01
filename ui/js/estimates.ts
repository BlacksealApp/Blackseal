export interface Estimate {
  usd: number;
  priced: number;
  missing: number;
  inferred: number;
  tokens: number;
}
export interface Costs {
  providers: Record<string, Estimate[]>;
  agents: Record<string, Estimate[]>;
}

export function estimate(days: number, range: number, ...series: (Estimate[] | undefined)[]): Estimate {
  const sum = { usd: 0, priced: 0, missing: 0, inferred: 0, tokens: 0 };
  for (const entries of series) {
    for (const entry of entries?.slice(Math.max(0, days - range), days) ?? []) {
      sum.usd += entry.usd;
      sum.priced += entry.priced;
      sum.missing += entry.missing;
      sum.inferred += entry.inferred;
      sum.tokens += entry.tokens;
    }
  }
  return sum;
}

export function estimatedPrice({ usd, priced, missing }: Estimate) {
  if (!priced) return missing ? "Unpriced" : "—";
  return (usd < 0.01 ? "<$0.01" : "$" + usd.toFixed(2)) + (missing ? " partial" : "");
}
