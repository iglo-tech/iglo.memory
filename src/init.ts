import { constants, closeSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DEFAULT_MODEL, readConfig } from '@/src/config';
import { credentialStatus, setupCredentials } from '@/src/credentials';
import { AppError } from '@/src/errors';
import { directory, exists } from '@/src/files';
import { RESPONSE_VERSION } from '@/src/store';
import { ensureGitattributes, LAYOUT } from '@/src/vectors';

/**
 * Creates `.agent/` (configuration, source folders, the committed vector
 * store's folder) and adds the vector files' line to `.gitattributes`. The
 * file setup is all or nothing: on a failure, whatever it created is removed
 * and `.gitattributes` restored. Then, unless `credentials` is false, the
 * OpenRouter key is set up (interactively when none is found); with
 * `credentials: false` it never asks and never fails for want of a key.
 */
export async function initialize(
  root: string,
  reset: boolean,
  options: { credentials?: boolean } = {},
) {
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
    project = readConfig(root).project;
    for (const name of ['knowledge', 'decisions', 'inbox']) folder(join(root, '.agent', name));
    // Git drops empty folders; a placeholder keeps source roots present in new clones.
    for (const name of ['knowledge', 'decisions'])
      create(join(root, '.agent', name, '.gitkeep'), '');
    folder(join(root, '.agent', 'memory-vectors'));
    folder(join(root, '.agent', 'memory-vectors', LAYOUT));
    const restore = ensureGitattributes(root);
    if (restore) undo.push(restore);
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
