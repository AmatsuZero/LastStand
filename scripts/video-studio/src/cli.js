#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CliError } from './errors.js';
import { loadProject, validateProject } from './project.js';
import { loadEpisode, validateEpisode } from './episode.js';
import { loadAssetManifest, validateAssets } from './assets.js';
import { resolveRepoPath } from './paths.js';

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
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const projectDir = resolveRepoPath(repoRoot, `video-projects/${argv[2]}`);
    const project = loadProject(projectDir);
    const diagnostics = validateProject(project, { repoRoot });
    if (diagnostics.length > 0) {
      for (const item of diagnostics) io.stderr.write(`${item.field}: ${item.message}\n`);
      return 1;
    }

    const assets = loadAssetManifest(projectDir);
    const episodes = project.episodes.map(({ id }) => loadEpisode(projectDir, id));
    for (const episode of episodes) {
      diagnostics.push(...validateEpisode(project, episode, { repoRoot, assets }));
    }
    diagnostics.push(...validateAssets(project, assets, { repoRoot, episodes }));
    if (diagnostics.length > 0) {
      for (const item of diagnostics) io.stderr.write(`${item.field}: ${item.message}\n`);
      return 1;
    }

    const plannedAssets = assets.assets.filter(({ status }) => status === 'planned').length;
    io.stdout.write(`Project ${project.id} is valid: ${episodes.length} episodes, ${plannedAssets} planned assets.\n`);
    return 0;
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
