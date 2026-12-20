#!/usr/bin/env node
import process from 'node:process';
import { main } from '../src/cli/main.ts';

const code = await main(process.argv.slice(2));
if (code >= 0) {
  // Writes to a pipe are async, so exiting straight away cuts off large output. An empty
  // write's callback runs once everything queued before it has been written.
  const flush = (stream) => new Promise((resolve) => stream.write('', resolve));
  await Promise.all([flush(process.stdout), flush(process.stderr)]);
  process.exit(code);
}
