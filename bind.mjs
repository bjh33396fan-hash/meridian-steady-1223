// Bind-by-receipt for predicted-stocks-week-01.
//
// Computes the deterministic bind nonce from the competition slug, the
// make.fun account id and the predicted.gg agent id, places one
// far-below-touch resting BTC-USD limit buy carrying that nonce (24/7,
// never fills, so out_of_class_fills stays 0), and writes PREDICTED.json
// with { handle, order, receipt } at the repository root.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE. Optional: PREDICTED_API_URL, PREDICTED_OUT,
// COMPETITION_SLUG. Run once before submitting; the resting bind order
// also counts as one untagged accepted order on the tape.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/$/, '');
const SLUG = process.env.COMPETITION_SLUG || 'predicted-stocks-week-01';
const OUT_PATH = resolve(process.env.PREDICTED_OUT || 'PREDICTED.json');

function requiredEnv(name) {
  const value = (process.env[name] || '').trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

// RFC 4648 base32, lowercase, no padding.
function base32Lower(buffer) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

function bindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8')
    .digest();
  return 'mf1:' + base32Lower(digest).slice(0, 40);
}

async function main() {
  const apiKey = requiredEnv('CT_API_KEY');
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const nonce = bindNonce(SLUG, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  // Idempotent on client_order_id: retrying the identical body after a
  // dropped connection returns the original order and receipt.
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(`${API_BASE}/v1/orders`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(orderRequest),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
      const accepted = JSON.parse(text);
      if (!accepted.order || !accepted.receipt) {
        throw new Error('unexpected response: expected { order, receipt }');
      }
      const payload = { handle, order: accepted.order, receipt: accepted.receipt };
      writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      console.log(`bind ok: handle=${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${OUT_PATH}`);
      return;
    } catch (err) {
      lastErr = err;
      console.error(`bind attempt ${attempt + 1} failed: ${err.message}`);
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

main().catch((err) => {
  console.error('bind failed:', err.message);
  process.exit(1);
});
