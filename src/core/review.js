// Safe per-task Git review. Undo is offered only when the repo was clean before
// the task and every changed file still matches the captured post-task contents.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

function git(root, args, options = {}) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024, ...options }).trim();
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

function digest(file) {
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Undo is only available for regular files.');
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

class Review {
  static prepare(folder) {
    const unavailable = (reason) => ({ available: false, reason, files: [] });
    try {
      if (!folder || !fs.existsSync(folder)) return unavailable('Folder is unavailable.');
      const root = path.resolve(git(folder, ['rev-parse', '--show-toplevel']));
      const status = git(root, ['status', '--porcelain', '-z', '--untracked-files=all']);
      if (status) return unavailable('Keep or Undo is disabled because the Git worktree already has changes.');
      const head = git(root, ['rev-parse', 'HEAD']);
      return { available: false, pending: true, root, head, files: [] };
    } catch {
      return unavailable('Keep or Undo requires a Git repository with a clean worktree before the task.');
    }
  }

  static finish(snapshot, candidates) {
    if (!snapshot || !snapshot.pending) return snapshot || { available: false, reason: 'No Git snapshot was captured.', files: [] };
    try {
      const head = git(snapshot.root, ['rev-parse', 'HEAD']);
      if (head !== snapshot.head) return { available: false, reason: 'Git HEAD changed while the task ran; Undo is disabled to protect other work.', files: [] };
      try {
        git(snapshot.root, ['diff', '--cached', '--quiet']);
      } catch {
        return { available: false, reason: 'The agent staged Git changes; Undo is disabled to protect the index.', files: [] };
      }
      const unique = new Set();
      const files = [];
      for (const candidate of candidates || []) {
        if (typeof candidate !== 'string' || !candidate.trim()) continue;
        const absolute = path.resolve(path.isAbsolute(candidate) ? candidate : path.join(snapshot.root, candidate));
        if (!inside(snapshot.root, absolute) || absolute === snapshot.root || unique.has(absolute.toLowerCase())) continue;
        unique.add(absolute.toLowerCase());
        const relative = path.relative(snapshot.root, absolute);
        const tracked = (() => {
          try { git(snapshot.root, ['ls-files', '--error-unmatch', '--', relative]); return true; } catch { return false; }
        })();
        if (!tracked) {
          try { git(snapshot.root, ['check-ignore', '-q', '--', relative]); continue; } catch {}
          if (!fs.existsSync(absolute)) continue;
        } else {
          try { git(snapshot.root, ['diff', '--quiet', 'HEAD', '--', relative]); continue; } catch {}
        }
        const hash = digest(absolute);
        if (!tracked && hash == null) continue;
        files.push({ path: relative, tracked, hash });
      }
      return files.length
          ? { available: true, root: snapshot.root, head: snapshot.head, files, reason: '' }
          : { available: false, root: snapshot.root, head: snapshot.head, files: [], reason: 'No Git-tracked or new files were recorded for this task.' };
    } catch (err) {
        return { available: false, root: snapshot.root, head: snapshot.head, files: [], reason: `Undo is unavailable: ${err.message}` };
    }
  }

  static undo(review) {
    if (!review || !review.available || !review.files || !review.files.length) throw new Error((review && review.reason) || 'Undo is unavailable for this task.');
    const root = path.resolve(review.root);
    if (git(root, ['rev-parse', 'HEAD']) !== review.head) throw new Error('Git HEAD changed after this task. Keep the changes; Undo was cancelled.');
    try { git(root, ['diff', '--cached', '--quiet']); } catch { throw new Error('Git has staged changes. Keep the changes; Undo was cancelled to protect the index.'); }
    for (const file of review.files) {
      const absolute = path.resolve(root, file.path);
      if (!inside(root, absolute) || absolute === root) throw new Error('A review path is outside this repository.');
      if (digest(absolute) !== file.hash) throw new Error(`${file.path} changed after the task. Keep the changes; Undo was cancelled.`);
      if (file.tracked) {
        try { git(root, ['diff', '--quiet', 'HEAD', '--', file.path]); throw new Error(`${file.path} no longer has task changes.`); } catch (err) { if (/no longer has task changes/.test(err.message)) throw err; }
      } else {
        try { git(root, ['check-ignore', '-q', '--', file.path]); throw new Error(`${file.path} is now ignored; refusing to delete it.`); } catch (err) { if (/is now ignored/.test(err.message)) throw err; }
      }
    }
    const tracked = review.files.filter((file) => file.tracked).map((file) => file.path);
    if (tracked.length) git(root, ['restore', '--source', review.head, '--worktree', '--', ...tracked]);
    for (const file of review.files.filter((item) => !item.tracked)) {
      const absolute = path.resolve(root, file.path);
      if (fs.existsSync(absolute)) fs.unlinkSync(absolute);
    }
    return review.files.length;
  }
}

module.exports = { Review };
