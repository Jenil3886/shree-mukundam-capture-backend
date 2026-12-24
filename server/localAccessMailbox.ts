import { randomUUID } from 'node:crypto';
import { mkdir, lstat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { WorkspaceAccessOptions } from './workspaceAccess.js';

export function localAccessMailbox(
  directory: string,
): NonNullable<WorkspaceAccessOptions['mail']> {
  if (!isAbsolute(directory))
    throw new Error('The local access mailbox requires an absolute directory.');

  async function verifyPrivateDirectory() {
    await mkdir(directory, { mode: 0o700 }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      },
    );
    const entry = await lstat(directory);
    if (
      !entry.isDirectory() ||
      (entry.mode & 0o077) !== 0 ||
      (process.getuid && entry.uid !== process.getuid())
    )
      throw new Error(
        'The local access mailbox must be a private directory owned by the API user.',
      );
  }

  return {
    verify: verifyPrivateDirectory,
    async send(email, subject, text) {
      await verifyPrivateDirectory();
      await writeFile(
        join(directory, Date.now() + '-' + randomUUID() + '.txt'),
        'To: ' + email + '\nSubject: ' + subject + '\n\n' + text + '\n',
        { mode: 0o600, flag: 'wx' },
      );
    },
  };
}
