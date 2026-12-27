#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  CLI_GROUP_HELP,
  CLI_HELP,
  formatCliHelp,
  loadClientConnection,
  runCodeck,
  formatClientResult,
} from '../src/codeck-client.js';
import { formatFilingResult, runFilingCommand } from '../src/codeck-filing.js';

const args = process.argv.slice(2);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MISSION_RUNNER = path.join(SCRIPT_DIR, 'mission-runner.mjs');

function runMissionPackProxy(subArgs) {
  const [sub, ...rest] = subArgs;
  if (!sub || sub === '--help' || sub === '-h') {
    const res = spawnSync(process.execPath, [MISSION_RUNNER, '--help'], { stdio: 'inherit' });
    process.exitCode = res.status ?? 0;
    return true;
  }
  let runnerArgs;
  if (sub === 'list') {
    runnerArgs = ['--list', ...rest];
  } else if (sub === 'run') {
    const pack = rest[0];
    if (!pack || pack.startsWith('--')) {
      console.error('用法：codeck mission pack run <PACK_NAME|PATH> [--mode NAME] [--dry-run] [--force] [--opt K=V] [--json]');
      process.exitCode = 2;
      return true;
    }
    runnerArgs = ['--pack', pack, ...rest.slice(1)];
  } else {
    console.error(`未知 mission pack 子命令：${sub}（支持：list / run）`);
    process.exitCode = 2;
    return true;
  }
  const res = spawnSync(process.execPath, [MISSION_RUNNER, ...runnerArgs], { stdio: 'inherit' });
  process.exitCode = res.status ?? 1;
  return true;
}

try {
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    console.log(CLI_HELP);
  } else if (args[0] === 'help') {
    console.log(formatCliHelp(args[1] || ''));
  } else if (args[0] === 'mission' && args[1] === 'pack') {
    runMissionPackProxy(args.slice(2));
  } else if (args.includes('--help') || args.includes('-h')) {
    console.log(formatCliHelp(args[0]));
  } else if (args.length === 1 && args[0] !== 'health' && (Object.hasOwn(CLI_GROUP_HELP, args[0]) || args[0] === 'bb')) {
    console.log(formatCliHelp(args[0]));
  } else if (args[0] === 'filing') {
    const result = await runFilingCommand(args.slice(1));
    console.log(args.includes('--json') ? JSON.stringify(result) : formatFilingResult(result));
  } else {
    const result = await runCodeck(args, await loadClientConnection());
    console.log(args.includes('--json') ? JSON.stringify(result) : formatClientResult(result));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
