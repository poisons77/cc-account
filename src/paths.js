import os from 'node:os';
import path from 'node:path';

/**
 * Claude Code keeps identity in two places, and CLAUDE_CONFIG_DIR moves both.
 * With the override set, .claude.json sits inside that directory; without it,
 * the file lives at the home root while the rest lives in ~/.claude.
 */
export function resolvePaths(
  env = process.env,
  home = os.homedir(),
  tmp = os.tmpdir(),
  platform = process.platform,
) {
  const override = env.CLAUDE_CONFIG_DIR;
  const configDir = override ? path.resolve(override) : path.join(home, '.claude');
  const configJson = override
    ? path.join(configDir, '.claude.json')
    : path.join(home, '.claude.json');

  // The status line's and the rotation's settings. Outside the store, where every folder is an account.
  const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const lineConfig = env.CC_ACCOUNT_CONFIG ?? path.join(xdg, 'cc-account', 'config.json');
  const store = env.CC_ACCOUNT_HOME ?? path.join(home, '.claude-accounts');

  return {
    configDir,
    configJson,
    credentialsFile: path.join(configDir, '.credentials.json'),
    store,
    // Settings that belong to no account, to the status line or to the rotation.
    settings: path.join(store, 'settings.json'),
    // Claude Code's user settings, where cc-account turns off claude.ai connectors it serves itself.
    claudeSettings: path.join(configDir, 'settings.json'),
    // The entries of that setting cc-account added, the only ones it ever takes out again.
    claudeAiOff: path.join(store, 'claude-ai-off.json'),
    // Which services one account serves to all, and which copies were disconnected on purpose.
    connectorRules: path.join(store, 'connector-rules.json'),
    // What the daily connector pass last changed, told to the sessions that start after it.
    autoConnectLog: path.join(store, 'auto-connect.json'),
    // Touched when the daily pass starts, so the minute poll starts it once a day at most.
    autoConnectTried: path.join(store, '.auto-connect-tried'),
    // How full each account is, as last read from Anthropic, and when a session last asked for it.
    usage: path.join(store, 'usage.json'),
    // Held while an account is swapped in, so two switches at once never mix their logins.
    switching: path.join(store, '.switching'),
    usageTried: path.join(store, '.usage-tried'),
    // Free resets and boosts the person typed in, since only claude.ai shows them.
    offers: path.join(store, 'offers.json'),
    // Which mails about those resets went out, and why the last one did not.
    resetMails: path.join(store, 'reset-mails.json'),
    // Which program works on which account through the MCP, what it takes, and what its turns cost.
    leases: path.join(store, 'leases.json'),
    lineConfig,
    // Which account comes next and how long all of them last, judged after each reading.
    outlook: path.join(store, 'outlook.json'),
    // Where the other agents keep their own files; tests point Antigravity's, which has no setting, elsewhere.
    codexHome: env.CODEX_HOME ?? path.join(home, '.codex'),
    antigravity: env.CC_ACCOUNT_ANTIGRAVITY ?? path.join(home, '.gemini', 'antigravity-cli'),
    // How full their accounts were when their programs last said so.
    agents: path.join(store, 'agents.json'),
    // What the status line read of each account, beside its settings.
    lineState: path.join(path.dirname(lineConfig), 'rotation-state.json'),
    // Where cc-pace keeps the same files, copied once (src/adoptPace.js); null with a config of its own.
    paceDir: env.CC_ACCOUNT_CONFIG ? null : env.CC_PACE_CONFIG ? path.dirname(env.CC_PACE_CONFIG) : path.join(xdg, 'cc-pace'),
    // Which version npm has and which was put in last, and when a session last had it looked up.
    updateState: path.join(store, 'updates.json'),
    updateTried: path.join(store, '.update-tried'),
    // `auto`, `ask` or `off` here goes before the setting.
    updates: env.CC_ACCOUNT_UPDATES ?? null,
    // Regenerable caches. A stale one reports the previous account.
    authCaches: [
      path.join(configDir, 'daemon-auth-status.json'),
      path.join(configDir, 'daemon-auth-cooldown'),
    ],
    // Prefix for the throwaway config dir `renew` logs in through. Outside the store, so a renew
    // that dies halfway never shows up as an account.
    loginScratch: path.join(tmp, 'cc-account-login-'),
    privateBrowsers: privateBrowsers(env, platform),
    // Anthropic's API, asked for an account's claude.ai connectors; tests point it at a local server.
    apiBase: env.CC_ACCOUNT_API_BASE ?? 'https://api.anthropic.com',
    // Where an npm-installed `cc-account` would be found by name. Attached connectors call it so,
    // since the plugin's own copy moves with every plugin update.
    cliOnPath: (env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, platform === 'win32' ? 'cc-account.cmd' : 'cc-account')),
  };
}

const PRIVATE_FLAGS = { chrome: '--incognito', edge: '--inprivate', firefox: '--private-window' };

/**
 * Browsers `renew` can open in a private window, most preferred first. A private window holds no
 * claude.ai session, so the sign-in page asks for the account the login hint names instead of
 * approving whichever account the everyday browser is signed in to.
 */
function privateBrowsers(env, platform) {
  // `renew` refuses macOS, where the login it runs lands in the shared Keychain.
  if (platform === 'darwin') return [];

  if (platform === 'win32') {
    const installs = [
      [env.ProgramFiles, 'Google/Chrome/Application/chrome.exe', 'chrome'],
      [env['ProgramFiles(x86)'], 'Google/Chrome/Application/chrome.exe', 'chrome'],
      [env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe', 'chrome'],
      [env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe', 'edge'],
      [env.ProgramFiles, 'Microsoft/Edge/Application/msedge.exe', 'edge'],
      [env.ProgramFiles, 'Mozilla Firefox/firefox.exe', 'firefox'],
    ];
    return installs
      .filter(([root]) => root)
      .map(([root, exe, kind]) => [path.join(root, exe), PRIVATE_FLAGS[kind]]);
  }

  const onPath = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const names = [
    ['google-chrome', 'chrome'],
    ['google-chrome-stable', 'chrome'],
    ['chromium', 'chrome'],
    ['chromium-browser', 'chrome'],
    ['microsoft-edge', 'edge'],
    ['firefox', 'firefox'],
  ];
  return names.flatMap(([name, kind]) =>
    onPath.map((dir) => [path.join(dir, name), PRIVATE_FLAGS[kind]]),
  );
}

/**
 * The environment and paths of a `claude` run confined to `dir`: its login lands there, and the
 * live config is never read or written.
 */
export function confinedTo(dir, env = process.env) {
  const confinedEnv = { ...env, CLAUDE_CONFIG_DIR: dir };
  return { env: confinedEnv, paths: resolvePaths(confinedEnv) };
}
