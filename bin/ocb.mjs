#!/usr/bin/env node
import { main } from '../src/helper.mjs';

process.exitCode = await main(process.argv.slice(2));
