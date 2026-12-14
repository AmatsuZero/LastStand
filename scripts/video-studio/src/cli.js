#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CliError } from './errors.js';
import { loadProject, validateProject } from './project.js';
import { loadEpisode, validateEpisode } from './episode.js';
import { loadAssetManifest, validateAssets } from './assets.js';
import { resolveRepoPath } from './paths.js';
import { createEpisodeWorkflow } from './workflow.js';

const usage = `Usage: video-studio <command>

Commands:
  project validate <project>   Validate a video project and its source references
  episode preview <project> <episode>
                               Generate a local preview and run media QC
  episode approve <project> <episode> [--reviewer NAME]
                               Approve the current QC-passing preview
  episode render <project> <episode> --quality final
                               Render the explicitly approved version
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
    diagnostics.push(...validateAssets(project, assets, { repoRoot, episodes, allowMissingLocal: true }));
    if (diagnostics.length > 0) {
      for (const item of diagnostics) io.stderr.write(`${item.field}: ${item.message}\n`);
      return 1;
    }

    const plannedAssets = assets.assets.filter(({ status }) => status === 'planned').length;
    io.stdout.write(`Project ${project.id} is valid: ${episodes.length} episodes, ${plannedAssets} planned assets.\n`);
    return 0;
  }

  if (command === 'episode') {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const operation = subcommand;
    const projectId = argv[2];
    const episodeId = argv[3];
    const validShape = (operation === 'preview' && argv.length === 4)
      || (operation === 'approve' && (argv.length === 4 || (argv.length === 6 && argv[4] === '--reviewer' && argv[5].trim() !== '')))
      || (operation === 'render' && argv.length === 6 && argv[4] === '--quality' && argv[5] === 'final');
    if (!['preview', 'approve', 'render'].includes(operation) || !projectId || !episodeId || !validShape) {
      io.stderr.write(usage);
      return 2;
    }

    const projectDir = resolveRepoPath(repoRoot, `video-projects/${projectId}`);
    const project = loadProject(projectDir);
    const episode = loadEpisode(projectDir, episodeId);
    const manifest = loadAssetManifest(projectDir);
    const assets = { ...manifest, assets: Array.isArray(manifest.assets)
      ? manifest.assets.filter(item => item?.episodeId === episode.id) : manifest.assets };
    const diagnostics = [
      ...validateProject(project, { repoRoot }),
      ...validateEpisode(project, episode, { repoRoot, assets }),
      ...validateAssets(project, assets, { repoRoot, episodes: [episode] }),
    ];
    if (diagnostics.length > 0) {
      for (const item of diagnostics) io.stderr.write(`${item.field}: ${item.message}\n`);
      return 1;
    }

    const workflow = createEpisodeWorkflow({ repoRoot });
    if (operation === 'preview') {
      const record = await workflow.previewEpisode({ project, episode, assets });
      io.stdout.write(`QC-passing preview saved to ${record.relativePath} (${record.durationMs} ms, ${record.width}x${record.height}).\n`);
      return 0;
    }
    if (operation === 'approve') {
      const reviewer = argv.length === 6 ? argv[5] : undefined;
      const record = await workflow.approveEpisode({ project, episode, assets, reviewer });
      io.stdout.write(`Approved episode ${episode.id} digest ${record.digest}${record.reviewer ? ` by ${record.reviewer}` : ''}.\n`);
      return 0;
    }

    const record = await workflow.renderFinalEpisode({ project, episode, assets });
    io.stdout.write(`QC-passing final video saved to ${record.relativePath} (${record.durationMs} ms, ${record.width}x${record.height}).\n`);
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
