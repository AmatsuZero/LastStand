#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CliError } from './errors.js';

const usage = `Usage: video-studio <command>

Commands:
  project validate <project>   Validate a video project and its source references
  --help                       Show this help
`;

export async function main(argv = process.argv.slice(2), io = process) {
  const [command, subcommand] = argv;

  if (argv.length === 1 && ['--help', '-h'].includes(command)) {
    io.stdout.write(usage);
    return 0;
  }

  if (command === 'project' && subcommand === 'validate' && argv.length === 3) {
    io.stderr.write('Project validation is not available yet.\n');
    return 2;
  }

  io.stderr.write(usage);
  return 2;
}

export function isMain(moduleUrl, entryPath = process.argv[1]) {
  if (!entryPath) return false;

  try {
    return pathToFileURL(realpathSync(resolve(entryPath))).href === moduleUrl;
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    const cliError = error instanceof CliError ? error : new CliError('Unexpected command failure', { cause: error });
    process.stderr.write(`${cliError.message}\n`);
    process.exitCode = cliError.exitCode;
  }
}
