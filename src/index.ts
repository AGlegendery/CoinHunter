#!/usr/bin/env node
import dns from 'node:dns';
import { loadConfig } from './config/index.js';
import { describeError } from './core/errors.js';
import { formatTable } from './core/table.js';
import { runAlertsCommand } from './cli/alerts.js';
import { runBacktestCommand } from './cli/backtest.js';
import { runDoctor } from './cli/doctor.js';
import { runHuntCommand } from './cli/hunt.js';
import { runMigrate } from './cli/migrate.js';
import { runPaperCommand } from './cli/paper.js';
import { runRecommendCommand } from './cli/recommend.js';
import { runRiskCommand } from './cli/risk.js';
import { runScanCommand } from './cli/scan.js';
import { runSocialCommand } from './cli/social.js';
import { runStatus } from './cli/status.js';
import { runTelegramCommand } from './cli/telegram.js';
import { runTradesCommand } from './cli/trades.js';
import { runProbe } from './monitoring/probe.js';

/**
 * Prefer IPv4 for outbound HTTPS. On hosts with a broken IPv6 path, Node's
 * default DNS ordering makes the first request hang until it times out
 * (measured on this machine: 6.8s vs 0.9s for the same endpoint).
 */
dns.setDefaultResultOrder('ipv4first');

const HELP = `Pump AI Hunter - Phase 11 (opt-in advisory alert loop)

Usage: npm run <script> -- <command>   (or: npx tsx src/index.ts <command>)

Commands:
  scan         Watch new tokens and record market/chain observations.
               Network. Use --once for a single cycle.
  social       Poll public Mastodon/news feeds. Network; requires
               ENABLE_SOCIAL=true. Use --once for a single poll.
  hunt         On-demand target finder. Refreshes market/chain data,
               scores stored observations and prints entry/stop/target
               levels. Use --no-refresh to analyse stored data only.
  risk         Show or update the operator risk policy (budget, per-trade
               cap, open positions, daily loss limit). No network.
  recommend    Score targets with hunt, apply the risk policy and print a
               sized recommendation (or the exact blockers). Never trades.
  telegram     Send one advisory report to your own chat (opt-in, outbound-only).
               Reads no chat commands and never trades. Use --dry-run first.
   alerts       OPT-IN foreground advisory loop: periodically runs hunt +
                recommend on stored data and sends top opportunities outbound.
                Requires ENABLE_AUTO_ALERTS=true; --once, --dry-run supported.
                Never trades, signs or reads chat commands.
  trades       Record your own fills and closes manually. No broker API, no
               wallet scan, no order placement. Subcommands: open, close, list.
  paper        Simulate fills against fresh observed marks only. Separate from
               real trades; no order is placed. Subcommands: open, close, list.
  backtest     Read-only replay of stored observations and manual trades; prints
               a report or writes a self-contained static HTML dashboard.
  doctor       Offline health check (no network). Exit 1 on hard failure.
  probe        Live source probe. Requires ENABLE_NETWORK_PROBE=true.
  status       Machine-readable status as JSON.
  db:migrate   Apply database migrations.

Safety:
  This project never accepts private keys or seed phrases, never signs
  transactions and never places orders. It produces analysis and suggestions
  for manual execution by the operator.`;

async function main(argv: readonly string[]): Promise<number> {
  const command = argv[0] ?? 'help';

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return 0;
  }

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(`Configuration error: ${describeError(error)}`);
    return 1;
  }

  switch (command) {
    case 'doctor': {
      const result = runDoctor({ config });
      console.log(result.output);
      return result.exitCode;
    }

    case 'db:migrate': {
      const result = runMigrate({ config });
      console.log(result.output);
      return result.exitCode;
    }

    case 'status': {
      const result = runStatus({ config });
      console.log(result.output);
      return result.exitCode;
    }

    case 'scan': {
      const controller = new AbortController();
      const onSignal = (): void => controller.abort();
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      try {
        return await runScanCommand({
          config,
          argv: argv.slice(1),
          signal: controller.signal,
        });
      } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    }

    case 'social': {
      const controller = new AbortController();
      const onSignal = (): void => controller.abort();
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      try {
        return await runSocialCommand({
          config,
          argv: argv.slice(1),
          signal: controller.signal,
        });
      } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    }

    case 'hunt': {
      const controller = new AbortController();
      const onSignal = (): void => controller.abort();
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      try {
        return await runHuntCommand({
          config,
          argv: argv.slice(1),
          signal: controller.signal,
        });
      } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    }

    case 'risk': {
      return await runRiskCommand({
        config,
        argv: argv.slice(1),
      });
    }

    case 'recommend': {
      const controller = new AbortController();
      const onSignal = (): void => controller.abort();
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      try {
        return await runRecommendCommand({
          config,
          argv: argv.slice(1),
          signal: controller.signal,
        });
      } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    }

    case 'telegram': {
      const controller = new AbortController();
      const onSignal = (): void => controller.abort();
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      try {
        return await runTelegramCommand({
          config,
          argv: argv.slice(1),
          signal: controller.signal,
        });
      } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    }

    case 'alerts': {
      const controller = new AbortController();
      const onSignal = (): void => controller.abort();
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      try {
        return await runAlertsCommand({
          config,
          argv: argv.slice(1),
          signal: controller.signal,
        });
      } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    }

    case 'trades': {
      return await runTradesCommand({
        config,
        argv: argv.slice(1),
      });
    }

    case 'paper': {
      return await runPaperCommand({
        config,
        argv: argv.slice(1),
      });
    }

    case 'backtest': {
      return await runBacktestCommand({
        config,
        argv: argv.slice(1),
      });
    }

    case 'probe': {
      if (!config.env.ENABLE_NETWORK_PROBE) {
        console.log('Probe is disabled. Set ENABLE_NETWORK_PROBE=true in .env to run live source checks.');
        return 0;
      }
      const report = await runProbe({ timeoutMs: config.env.HTTP_TIMEOUT_MS });
      console.log(`Live source probe at ${new Date(report.ranAtMs).toISOString()}\n`);
      console.log(
        formatTable(
          [
            { header: 'STATUS' },
            { header: 'SOURCE' },
            { header: 'LATENCY' },
            { header: 'DETAIL' },
          ],
          report.rows.map((row) => [
            row.status.toUpperCase(),
            row.id,
            row.latencyMs === null ? '-' : `${row.latencyMs}ms`,
            row.detail,
          ]),
        ),
      );
      return report.rows.some((row) => row.status === 'fail') ? 1 : 0;
    }

    default: {
      console.error(`Unknown command "${command}".`);
      console.log(HELP);
      return 1;
    }
  }
}

const exitCode = await main(process.argv.slice(2));
process.exitCode = exitCode;
