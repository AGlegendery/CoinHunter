/**
 * Pure arithmetic for paper trading (Phase 9).
 *
 * This is deliberately not a forecast: every number is computed from an observed
 * entry mark, an observed exit mark, a size the risk policy already approved and
 * the configured cost assumptions. The output is labelled `simulated` everywhere
 * and never feeds the risk engine.
 */

export const SIMULATION_ENGINE_VERSION = 'paper-0.1.0';

export interface SimulatedPnlInput {
  readonly investedUsd: number;
  readonly entryPriceUsd: number;
  readonly exitPriceUsd: number;
  readonly slippageBps: number;
  readonly feeBps: number;
}

export interface SimulatedPnlResult {
  readonly simulated: 'simulated';
  readonly grossPnlUsd: number;
  readonly roundTripCostUsd: number;
  readonly roundTripCostPct: number;
  readonly simulatedPnlUsd: number;
}

export function computeSimulatedPnl(input: SimulatedPnlInput): SimulatedPnlResult {
  const roundTripCostPct = (2 * (input.slippageBps + input.feeBps)) / 100;
  const roundTripCostUsd = input.investedUsd * (roundTripCostPct / 100);
  const grossPnlUsd = input.investedUsd * (input.exitPriceUsd / input.entryPriceUsd - 1);
  return {
    simulated: 'simulated',
    grossPnlUsd,
    roundTripCostUsd,
    roundTripCostPct,
    simulatedPnlUsd: grossPnlUsd - roundTripCostUsd,
  };
}

/** Used by both human and JSON output so no surface can call a result "realized". */
export const SIMULATION_NOTICE =
  'Simulation only. No real order was placed and no result is realized.';
