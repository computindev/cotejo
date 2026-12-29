import {
  parseCanonicalSyncStatus,
  serializeCanonicalSyncStatus,
} from '../../../packages/core/src/sync-status.js';

// One bounded canonical UTF-8 message. Never echo input, Zod issues, or parser diagnostics.
async function valid(): Promise<boolean> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 1024) return false;
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  const parsed = parseCanonicalSyncStatus(text);
  if (!parsed) return false;
  return Buffer.from(serializeCanonicalSyncStatus(parsed), 'utf8').equals(raw);
}

valid().catch(() => false).then((ok) => {
  if (ok) console.log('STATUS_VALID');
  else {
    console.error('INVALID_STATUS');
    process.exitCode = 1;
  }
});
