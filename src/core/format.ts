/** Shared rendering helpers. No layer below `cli` may import from `cli/`. */

export function formatPrice(value: number): string {
  if (!Number.isFinite(value)) return '-';
  if (value >= 1) return `$${value.toFixed(4)}`;
  if (value >= 0.01) return `$${value.toFixed(6)}`;
  if (value >= 0.0001) return `$${value.toFixed(8)}`;
  return `$${value.toExponential(4)}`;
}

export function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

export function shortMint(mint: string): string {
  return mint.length <= 14 ? mint : `${mint.slice(0, 8)}...${mint.slice(-4)}`;
}
