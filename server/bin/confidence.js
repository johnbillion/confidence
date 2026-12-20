#!/usr/bin/env node
import process from 'node:process';
import { main } from '../src/cli/main.ts';

const code = await main(process.argv.slice(2));
if (code >= 0) process.exit(code);
