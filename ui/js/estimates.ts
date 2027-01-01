export interface Estimate {
  usd: number;
  input: number;
  reads: number;
  writes: number;
  output: number;
  priced: number;
  missing: number;
  inferred: number;
  tokens: number;
}
export interface Costs {
  providers: Record<string, Estimate[]>;
  agents: Record<string, Estimate[]>;
  models?: Record<string, Record<string, Estimate[]>>;
}

export function estimate(days: number, range: number, ...series: (Estimate[] | undefined)[]): Estimate {
  const sum = { input: 0, reads: 0, writes: 0, output: 0, usd: 0, priced: 0, missing: 0, inferred: 0, tokens: 0 };
  for (const entries of series) {
    for (const entry of entries?.slice(Math.max(0, days - range), days) ?? []) {
      sum.usd += entry.usd;
      sum.input += entry.input ?? 0;
      sum.reads += entry.reads ?? 0;
      sum.writes += entry.writes ?? 0;
      sum.output += entry.output ?? 0;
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

export function modelCosts(costs: Costs, days: number, range: number, providers: string[]) {
  return providers.flatMap(provider => Object.entries(costs.models?.[provider] ?? {}).map(([model, series]) => ({
    provider, model: model || "Unknown model", ...estimate(days, range, series),
  }))).filter(row => row.tokens).sort((a, b) => b.usd - a.usd);
}
