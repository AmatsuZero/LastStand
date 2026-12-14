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
import { assertIds, readLedger } from './drive/asset-ledger.js';
import { GoogleDriveStore, ROOT_NAME } from './drive/google-drive-store.js';
import { push, selectUploads } from './drive/push.js';
import { pull, selectDownloads } from './drive/pull.js';
import { withSyncLock } from './drive/sync-lock.js';

const usage = `Usage: video-studio <command>

Commands:
  drive auth                   Authorize Drive access in the browser on macOS
  assets push <project> <episode> [--dry-run]
                               Back up selected media to Google Drive
  assets pull <project> <episode> [--dry-run]
                               Restore verified media from the Drive ledger
  project validate <project>   Validate a video project and its source references
  episode preview <project> <episode>
                               Generate a local preview and run media QC
  episode approve <project> <episode> [--reviewer NAME]
                               Approve the current QC-passing preview
  episode render <project> <episode> --quality final
                               Render the explicitly approved version
  --help                       Show this help
`;

async function getDriveStore(repoRoot) {
  const { connect } = await import('./drive/auth.js');
  return new GoogleDriveStore({ repoRoot, ...await connect(repoRoot) });
}

export async function main(argv = process.argv.slice(2), io = process, {
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..'),
  getStore = getDriveStore,
  lockRoot,
  createWorkflow = createEpisodeWorkflow,
} = {}) {
  const [command, subcommand] = argv;

  if (argv.length === 1 && ['--help', '-h'].includes(command)) {
    io.stdout.write(usage);
    return 0;
  }

  if (command === 'drive' && subcommand === 'auth' && argv.length === 2) {
    const { authorize, loadClient } = await import('./drive/auth.js');
    await authorize(loadClient(repoRoot));
    io.stdout.write('Drive authorized. Refresh token saved in macOS Keychain.\n');
    return 0;
  }

  if (command === 'project' && subcommand === 'validate' && argv.length === 3) {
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

  if (command === 'episode' || command === 'assets') {
    const sync = command === 'assets';
    const operation = subcommand;
    const projectId = argv[2];
    const episodeId = argv[3];
    const dryRun = argv.length === 5 && argv[4] === '--dry-run';
    const validShape = sync ? ['push', 'pull'].includes(operation) && (argv.length === 4 || dryRun)
      : (operation === 'preview' && argv.length === 4)
      || (operation === 'approve' && (argv.length === 4 || (argv.length === 6 && argv[4] === '--reviewer' && argv[5].trim() !== '')))
      || (operation === 'render' && argv.length === 6 && argv[4] === '--quality' && argv[5] === 'final');
    if (!projectId || !episodeId || !validShape) {
      io.stderr.write(usage);
      return 2;
    }

    if (sync) assertIds(projectId, episodeId);
    const projectDir = resolveRepoPath(repoRoot, `video-projects/${projectId}`);
    const project = loadProject(projectDir);
    const episode = loadEpisode(projectDir, episodeId);
    const manifest = loadAssetManifest(projectDir);
    const assets = { ...manifest, assets: Array.isArray(manifest.assets)
      ? manifest.assets.filter(item => item?.episodeId === episode.id) : manifest.assets };
    const diagnostics = [
      ...validateProject(project, { repoRoot }),
      ...validateEpisode(project, episode, { repoRoot, assets }),
      ...validateAssets(project, assets, { repoRoot: sync ? undefined : repoRoot, episodes: [episode] }),
    ];
    if (diagnostics.length > 0) {
      for (const item of diagnostics) io.stderr.write(`${item.field}: ${item.message}\n`);
      return 1;
    }

    if (sync) {
      if (projectId !== project.id || episodeId !== episode.id) throw new CliError('Drive project or episode mismatch.');
      const log = line => io.stdout.write(line + '\n');
      const ctx = { repoRoot, projectId, episodeId, project, episode, assets, log };
      const transfer = async () => {
        const ledger = readLedger(ctx);
        const items = operation === 'push' ? await selectUploads(ctx) : selectDownloads(ctx, ledger);
        log([ROOT_NAME, projectId, episodeId].join('/') + ' (' + operation + (dryRun ? ', dry run' : '') + ')');
        for (const item of items) log(item.category + '  ' + item.sizeBytes + '  ' + item.relativePath);
        log(items.length + ' files, ' + items.reduce((sum, item) => sum + item.sizeBytes, 0) + ' bytes.');
        if (!items.length) throw new CliError(operation === 'pull'
          ? 'No matching Drive ledger entries. Restore the ledger from Git or run assets push first.'
          : 'No current media selected for this episode.');
        if (dryRun) return 0;
        ctx.store = await getStore(repoRoot);
        if (operation === 'push') await push(ctx, items, ledger);
        else await pull(ctx, items);
        return 0;
      };
      return dryRun ? transfer() : withSyncLock(transfer, lockRoot);
    }

    const workflow = createWorkflow({ repoRoot });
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
