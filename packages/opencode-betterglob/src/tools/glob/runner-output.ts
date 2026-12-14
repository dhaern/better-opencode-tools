import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { watchReader } from '../../utils/process-output';
import type { NormalizedGlobInput } from './types';

// Decode complete NUL records only. A trailing fragment may be a cut-off path.
export function collectMatchedPaths(
  input: NormalizedGlobInput,
  stream: ChildProcess['stdout'],
  onOverflow?: () => void,
) {
  const files: string[] = [];
  const pending: Buffer[] = [];
  let extraBytes = false;
  let overflow = false;
  const stop = watchReader(stream, (chunk) => {
    if (overflow) return;
    const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    let start = 0;
    while (start < data.length) {
      const end = data.indexOf(0, start);
      if (end === -1) {
        // Once full, only the existence of another nonempty record matters.
        if (files.length < input.limit) pending.push(data.subarray(start));
        else extraBytes = true;
        return;
      }
      if (end > start || pending.length || extraBytes) {
        if (files.length === input.limit) {
          overflow = true;
          onOverflow?.();
          return;
        }
        const tail = data.subarray(start, end);
        const record = pending.length
          ? Buffer.concat([...pending, tail])
          : tail;
        pending.length = 0;
        files.push(path.resolve(input.searchPath, record.toString()));
      }
      start = end + 1;
    }
  });
  return { read: () => files, overflowed: () => overflow, stop };
}
