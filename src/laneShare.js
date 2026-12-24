import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomic } from './jsonFile.js';

/**
 * What a turn on a lent account knows of the person: their rules, their notes on each project and what
 * they wrote for Claude Code live in the live config dir, and a lane is a config dir of its own. Folders
 * are linked, so a note written on either side is there for both; `CLAUDE.md` is copied, since Windows
 * links files only for an administrator. Left out: settings and permissions, which the program that runs
 * the turn gives, and `skills/synced`, which Claude Code fills from each account's own claude.ai.
 */
const FOLDERS = ['agents', 'commands', 'rules', 'output-styles'];

const statOf = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const foldersIn = (dir) => {
  try {
    return fs.readdirSync(dir).filter((name) => !name.startsWith('.') && fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return [];
  }
};

/** Make `own` a link to `shared`, unless something with content is there already. */
function link(shared, own) {
  const there = statOf(own);
  if (there?.isSymbolicLink()) return;
  if (there) {
    if (!there.isDirectory() || fs.readdirSync(own).length > 0) return;
    fs.rmdirSync(own);
  }
  fs.mkdirSync(path.dirname(own), { recursive: true, mode: 0o700 });
  // A junction needs no administrator on Windows; elsewhere the type is ignored.
  fs.symlinkSync(shared, own, 'junction');
}

/** One folder of notes per project. Notes a lane wrote on a project new to the person become theirs. */
function shareNotes(from, dir) {
  const [theirs, own] = [path.join(from, 'projects'), path.join(dir, 'projects')];
  for (const project of new Set([...foldersIn(theirs), ...foldersIn(own)])) {
    const [shared, lane] = [theirs, own].map((root) => path.join(root, project, 'memory'));
    if (!statOf(shared)) {
      const written = statOf(lane);
      if (!written?.isDirectory() || fs.readdirSync(lane).length === 0) continue;
      fs.mkdirSync(path.dirname(shared), { recursive: true, mode: 0o700 });
      fs.renameSync(lane, shared);
    }
    link(shared, lane);
  }
}

function shareRules(from, dir) {
  const own = path.join(dir, 'CLAUDE.md');
  const rules = fs.existsSync(path.join(from, 'CLAUDE.md')) ? fs.readFileSync(path.join(from, 'CLAUDE.md'), 'utf8') : null;
  if (rules === null) fs.rmSync(own, { force: true });
  else if (!fs.existsSync(own) || fs.readFileSync(own, 'utf8') !== rules) writeFileAtomic(own, rules);
}

function shareFolders(from, dir) {
  const skills = foldersIn(path.join(from, 'skills')).filter((name) => name !== 'synced');
  const folders = [...FOLDERS.filter((name) => fs.existsSync(path.join(from, name))), ...skills.map((name) => path.join('skills', name))];
  for (const name of folders) link(path.join(from, name), path.join(dir, name));
}

/** Give the lane `dir` what the live config dir holds of the person. A part that fails never costs the turn. */
export function shareWithLane(paths, dir) {
  // Asked from inside a lane, the live config dir is not known.
  if (paths.configDir.startsWith(path.resolve(paths.store) + path.sep)) return;
  for (const share of [shareRules, shareNotes, shareFolders]) {
    try {
      share(paths.configDir, dir);
    } catch {
      /* the next turn tries again */
    }
  }
}
