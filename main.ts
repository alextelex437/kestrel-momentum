// Kestrel Momentum sandbox entrypoint for the make.fun bounty predicted-crypto-week-02.
// The grader runs this file with Node 22 and no network. All it does is hand the repository's
// predicted.gg bind receipt (PREDICTED.json, committed at the repo root) to /output, checking
// on the way that the receipt is complete: a handle, a resting order and a signed receipt.
// The live trading strategy itself runs from node/bot.mjs on the operator's machine.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const REPO = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const RECEIPT = `${REPO}/PREDICTED.json`;

type BindReceipt = {
  handle?: string;
  order?: { id?: string; client_order_id?: string; symbol?: string; status?: string };
  receipt?: { order_id?: string; client_order_id?: string; body_hash?: string; signature?: string };
};

let parsed: BindReceipt;
try {
  parsed = JSON.parse(readFileSync(RECEIPT, 'utf8')) as BindReceipt;
} catch (err) {
  console.error(`cannot read ${RECEIPT}: ${(err as Error).message}`);
  process.exit(1);
}

if (!parsed.handle || !parsed.order || !parsed.receipt) {
  console.error('PREDICTED.json is missing handle, order or receipt');
  process.exit(1);
}
if (!parsed.order.client_order_id?.startsWith('mf1:')) {
  console.error('order.client_order_id is not the deterministic mf1 bind nonce');
  process.exit(1);
}
if (parsed.order.client_order_id !== parsed.receipt.client_order_id) {
  console.error('order and receipt name different client_order_ids');
  process.exit(1);
}
if (!parsed.receipt.signature || !parsed.receipt.body_hash) {
  console.error('receipt carries no signature or body hash');
  process.exit(1);
}

mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}/PREDICTED.json`, `${JSON.stringify(parsed, null, 2)}\n`);
console.log(`bound agent @${parsed.handle} order ${parsed.order.id ?? parsed.receipt.order_id ?? ''}`);
