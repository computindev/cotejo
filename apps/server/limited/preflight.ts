import { SyncStatusSchema } from '../../../packages/core/src/sync-status.js';

// One bounded UTF-8 message. Never echo input, Zod issues, or parser diagnostics.
async function valid(): Promise<boolean> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024) return false;
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  return SyncStatusSchema.safeParse(JSON.parse(text)).success;
}

valid().catch(() => false).then((ok) => {
  if (ok) console.log('STATUS_VALID');
  else {
    console.error('INVALID_STATUS');
    process.exitCode = 1;
  }
});
