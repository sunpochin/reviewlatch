#!/usr/bin/env node
/* 檔案用途：跨 Node.js 與 Bun 的 npm/npx 執行入口；所在層：CLI 包裝層；主要關聯：cli.ts、package.json。 */
import { main } from './cli.ts';

process.exitCode = main(process.argv.slice(2));
