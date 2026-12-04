import type { TokenCount, TokenUsage } from "../models/rollout.js";

export function usageSince(
  total: TokenCount | undefined,
  start: TokenCount | undefined,
): TokenCount | undefined {
  if (total == null || start == null) return total;
  return Object.fromEntries(
    Object.entries(total).map(([key, value]) => [
      key,
      typeof value === "number" ? value - (start[key as keyof TokenCount] ?? 0) : value,
    ]),
  );
}

export function addUsage(total: TokenUsage | undefined, usage: TokenUsage): TokenUsage {
  return {
    input_tokens: (total?.input_tokens ?? 0) + usage.input_tokens,
    cached_input_tokens: (total?.cached_input_tokens ?? 0) + usage.cached_input_tokens,
    output_tokens: (total?.output_tokens ?? 0) + usage.output_tokens,
    reasoning_output_tokens: (total?.reasoning_output_tokens ?? 0) + usage.reasoning_output_tokens,
    total_tokens: (total?.total_tokens ?? 0) + usage.total_tokens,
  };
}
