import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { google } from 'googleapis';
import { CliError } from '../errors.js';

export const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const service = 'laststand-video-studio.drive';
const defaultFile = join(homedir(), '.config/laststand-video-studio/client.json');

export function loadClient(repoRoot, file = process.env.VIDEO_STUDIO_GOOGLE_CLIENT_FILE || defaultFile) {
  try {
    const path = realpathSync(file);
    if (path.startsWith(realpathSync(repoRoot) + sep)) throw new CliError('Keep the OAuth client outside the repository.');
    const { installed } = JSON.parse(readFileSync(path, 'utf8'));
    if (installed?.client_id && installed.client_secret) {
      return new google.auth.OAuth2(installed.client_id, installed.client_secret);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
  }
  throw new CliError('Configure a Google Desktop OAuth client at ~/.config/laststand-video-studio/client.json or set VIDEO_STUDIO_GOOGLE_CLIENT_FILE.');
}

function keychain(client, token) {
  const account = createHash('sha256').update(client._clientId).digest('hex');
  const security = '/usr/bin/security';
  try {
    if (token) {
      // Hex and stdin keep the refresh token out of both argv and shell syntax.
      execFileSync(security, ['-i'], {
        input: 'add-generic-password -U -s ' + service + ' -a ' + account + ' -X ' + Buffer.from(token).toString('hex') + '\n',
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    }
    const saved = execFileSync(security, ['find-generic-password', '-s', service, '-a', account, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (saved && (!token || saved === token)) return saved;
  } catch { /* Never surface subprocess output. */ }
  throw new CliError('Drive token unavailable in macOS Keychain. Run drive auth.');
}

export async function authorize(client, {
  browser = url => execFileSync('/usr/bin/open', [url], { stdio: 'ignore' }),
  save = token => keychain(client, token),
} = {}) {
  const state = randomBytes(32).toString('hex');
  const server = createServer();
  let timer;
  try {
    const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const redirect = 'http://127.0.0.1:' + server.address().port + '/';
    const url = client.generateAuthUrl({
      scope: [SCOPE], access_type: 'offline', prompt: 'consent', redirect_uri: redirect,
      state, code_challenge: codeChallenge, code_challenge_method: 'S256',
    });
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(reject, 180_000);
      server.on('request', (req, res) => {
        const callback = new URL(req.url, redirect);
        if (callback.pathname !== '/' || req.method !== 'GET') return res.writeHead(404).end();
        const params = callback.searchParams;
        const ok = params.get('state') === state && !params.has('error') && params.get('code');
        res.writeHead(ok ? 200 : 400, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        res.end('Return to Video Studio to check authorization.');
        if (ok) resolve(params.get('code'));
        else reject();
      });
      Promise.resolve(browser(url)).catch(reject);
    });
    const { tokens } = await client.getToken({ code, codeVerifier, redirect_uri: redirect });
    if (tokens.scope !== SCOPE || !tokens.refresh_token) throw new Error();
    await save(tokens.refresh_token);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('Drive authorization failed. Grant only drive.file and retry drive auth.');
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

export async function connect(repoRoot) {
  const client = loadClient(repoRoot);
  client.setCredentials({ refresh_token: keychain(client) });
  try {
    const { token } = await client.getAccessToken();
    const { scopes } = await client.getTokenInfo(token);
    if (scopes.length === 1 && scopes[0] === SCOPE) {
      return { auth: client, files: google.drive({ version: 'v3', auth: client }).files };
    }
  } catch { /* SDK errors can carry tokens. */ }
  throw new CliError('Drive authorization could not be verified. Check connectivity or run drive auth.');
}
