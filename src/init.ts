import { constants, closeSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DEFAULT_MODEL, DEFAULT_SOURCES, readConfig, sourcesOf } from '@/src/config';
import { credentialStatus, setupCredentials } from '@/src/credentials';
import { AppError } from '@/src/errors';
import { directory, exists } from '@/src/files';
import { RESPONSE_VERSION } from '@/src/store';
import { ensureGitattributes, LAYOUT } from '@/src/vectors';

/**
 * Creates `.agent/` (configuration, the source folders `sources` names, the
 * committed vector store's folder) and, in a Git worktree, adds the vector
 * files' line to `.gitattributes` and a `.gitkeep` to keep source folders in
 * new clones. Outside Git (`git: false`, a plain notes folder) neither is
 * written. The file setup is all or nothing: on a failure, whatever it
 * created is removed and `.gitattributes` restored. Then, unless
 * `credentials` is false, the OpenRouter key is set up (interactively when
 * none is found); with `credentials: false` it never asks and never fails for
 * want of a key.
 */
export async function initialize(
  root: string,
  reset: boolean,
  options: { credentials?: boolean; git?: boolean } = {},
) {
  const git = options.git ?? true;
  const undo: (() => void)[] = [];
  let project: string;
  try {
    const folder = (path: string) => {
      if (exists(path)) return directory(path);
      directory(path, true);
      undo.push(() => rmdirSync(path));
    };
    const create = (path: string, text: string) => {
      try {
        const fd = openSync(
          path,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o644,
        );
        undo.push(() => unlinkSync(path));
        try {
          writeFileSync(fd, text);
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      }
    };
    folder(join(root, '.agent'));
    const path = join(root, '.agent', 'memory.json');
    if (!exists(path))
      create(
        path,
        JSON.stringify({ project: basename(root), embedding: { model: DEFAULT_MODEL } }, null, 2) +
          '\n',
      );
    const config = readConfig(root);
    project = config.project;
    folder(join(root, '.agent', 'inbox'));
    for (const source of sourcesOf(config)) {
      // Folders on the way are created as needed; none is ever a symlink.
      let created = false;
      let path = root;
      for (const segment of source.split('/')) {
        path = join(path, segment);
        created = !exists(path);
        folder(path);
      }
      // Git drops empty folders; a placeholder keeps a source root present in
      // new clones. It goes in the default roots, as always, and in a folder
      // init created, never into a folder of the user's that already exists.
      if (git && (created || DEFAULT_SOURCES.includes(source))) create(join(path, '.gitkeep'), '');
    }
    folder(join(root, '.agent', 'memory-vectors'));
    folder(join(root, '.agent', 'memory-vectors', LAYOUT));
    if (git) {
      const restore = ensureGitattributes(root, (message) => process.stderr.write(message + '\n'));
      if (restore) undo.push(restore);
    }
  } catch (error) {
    for (const step of undo.reverse()) {
      try {
        step();
      } catch {
        /* Keep the original failure. */
      }
    }
    if (error instanceof AppError) throw error;
    throw new AppError('CONFIG_INVALID');
  }
  const credentials =
    options.credentials === false
      ? {
          credentialSource: credentialStatus().source,
          credentialsSaved: false,
          credentialsMigrated: false,
        }
      : await setupCredentials(reset);
  process.stderr.write(
    'Commit .agent/memory-vectors with your notes. Run iglo.memory prepare when Markdown changes.\n',
  );
  return { responseVersion: RESPONSE_VERSION, project, ...credentials };
}
