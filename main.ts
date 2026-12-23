// Sandbox entrypoint for predicted-stocks-week-01 (program/v1, Node 22).
// The grading sandbox has no network and no secrets; this program only
// copies the bind-by-receipt file PREDICTED.json from the repository root
// (/bot) to /output/PREDICTED.json, byte for byte, on every run.
// The live trading bot (bot.mjs) runs on the entrant's own machine and
// tags every race order mf1.<commit8>.<n> for repo-to-tape attribution.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
