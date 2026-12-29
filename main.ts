import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type NonceDoc = {
  handle?: unknown;
  order?: { client_order_id?: unknown };
  receipt?: { client_order_id?: unknown; signature?: unknown; body_hash?: unknown };
};

function die(reason: string): never {
  console.error(`PREDICTED.json handoff error: ${reason}`);
  process.exit(1);
}

function filled(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

const botDir = process.env.MAKEFUN_BOT_DIR || '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const srcFile = join(botDir, 'PREDICTED.json');
const dstFile = join(outDir, 'PREDICTED.json');

let doc: NonceDoc;
try {
  doc = JSON.parse(readFileSync(srcFile, 'utf8')) as NonceDoc;
} catch (err) {
  die(`unreadable or invalid JSON (${srcFile}): ${err instanceof Error ? err.message : String(err)}`);
}

if (!doc || typeof doc !== 'object') die('top-level JSON value must be an object');
if (!filled(doc.handle)) die('handle is missing or not a non-empty string');
if (!doc.order || typeof doc.order !== 'object') die('order object is missing');
if (!doc.receipt || typeof doc.receipt !== 'object') die('receipt object is missing');

const orderCoid = doc.order.client_order_id;
const receiptCoid = doc.receipt.client_order_id;
if (!filled(orderCoid) || !orderCoid.startsWith('mf1:')) die('order.client_order_id must start with mf1:');
if (orderCoid !== receiptCoid) die('order and receipt client_order_id values do not match');
if (!filled(doc.receipt.signature) || !filled(doc.receipt.body_hash)) {
  die('receipt.signature and receipt.body_hash are both required');
}

try {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(dstFile, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
} catch (err) {
  die(`write failed (${dstFile}): ${err instanceof Error ? err.message : String(err)}`);
}

console.log(`exported bind receipt for @${doc.handle} to ${dstFile}`);
