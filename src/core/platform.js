// Per-OS locations and lookups, so the rest of the app can ask "where does
// VS Code keep its settings" or "where is claude" without caring about the OS.
// Windows behaviour is unchanged; Linux follows the XDG conventions.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';

// Roaming app data: %APPDATA% on Windows, ~/.config on Linux.
function configDir() {
  if (IS_WIN) return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support');
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

// Full path of a command on PATH, or null.
function which(name) {
  try {
    const r = spawnSync(IS_WIN ? 'where.exe' : 'which', [name], { encoding: 'utf8', windowsHide: true, timeout: 2000 });
    const found = r.status === 0 ? r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) : null;
    return found && fs.existsSync(found) ? found : null;
  } catch {
    return null;
  }
}

// First existing candidate, else the command found on PATH.
function findExecutable(candidates, name) {
  return candidates.find((p) => fs.existsSync(p)) || (name ? which(name) : null);
}

module.exports = { IS_WIN, configDir, which, findExecutable };
