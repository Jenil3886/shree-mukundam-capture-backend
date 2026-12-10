import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { MongoClient, MongoServerError } from 'mongodb';
import { studioCollections } from './database.js';
import { hashPassword, normalizeEmail, passwordPolicy } from './password.js';

const ownerEmail = normalizeEmail('gajerajenil08@gmail.com');

function hiddenQuestion(label: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(
      'Run this command in an interactive terminal to enter the password securely.',
    );

  return new Promise<string>((resolve, reject) => {
    // The terminal interface consumes keystrokes while its output is discarded.
    const output = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    const reader = createInterface({
      input: process.stdin,
      output,
      terminal: true,
      historySize: 0,
    });
    process.stdout.write(label);
    reader.once('SIGINT', () => reader.close());
    reader.once('close', () => reject(new Error('Password entry cancelled.')));
    reader.question('', (answer) => {
      resolve(answer);
      reader.close();
    });
  }).finally(() => process.stdout.write('\n'));
}

async function promptPassword() {
  const password = await hiddenQuestion('New Studio Owner password: ');
  const confirm = await hiddenQuestion('Confirm password: ');
  if (password !== confirm)
    throw new Error('Passwords do not match. No change made.');
  if (!passwordPolicy(password))
    throw new Error('Use at least 12 characters and at most 256 UTF-8 bytes.');
  return hashPassword(password);
}

async function main() {
  const options = process.argv.slice(2);
  const mode = options[0] ?? '--create';
  if (
    options.length > 1 ||
    !['--create', '--status', '--reset-password'].includes(mode)
  )
    throw new Error(
      'Usage: npm run studio:owner [-- --status] or npm run studio:owner:reset',
    );

  const client = new MongoClient(
    process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017',
    { serverSelectionTimeoutMS: 5000 },
  );
  try {
    await client.connect();
    const {
      workspaceAccounts: accounts,
      workspaceSessions: sessions,
      admins,
    } = studioCollections(
      client.db(process.env.MONGODB_DB ?? 'shree_mukundam'),
    );
    const current = await accounts.findOne(
      { _id: ownerEmail },
      {
        projection: { role: 1, revision: 1 },
      },
    );
    if (!current && mode === '--status') {
      const portfolio = await admins.findOne(
        { _id: ownerEmail },
        { projection: { _id: 1 } },
      );
      console.log(
        portfolio
          ? 'Studio Owner is not provisioned. A separate portfolio record exists.'
          : 'Studio Owner is not provisioned in this database.',
      );
      return;
    }
    if (current && mode !== '--reset-password') {
      console.log(
        `Studio account already exists. Role: ${current.role}. No changes made.`,
      );
      return;
    }
    if (mode === '--reset-password' && current?.role !== 'owner')
      throw new Error('No Studio Owner to reset. No changes made.');
    const passwordHash = await promptPassword();

    if (current) {
      const result = await accounts.updateOne(
        { _id: ownerEmail, role: 'owner', revision: current.revision },
        { $set: { passwordHash }, $inc: { revision: 1 } },
      );
      if (!result.modifiedCount)
        throw new Error(
          'Account changed concurrently. Run the reset command again.',
        );
      // The new revision immediately rejects older sessions, even if physical cleanup is interrupted.
      await sessions.deleteMany({
        email: ownerEmail,
        accountRevision: { $lte: current.revision },
      });
      console.log(
        'Studio Owner password reset. Previous Studio sessions are invalid.',
      );
      return;
    }

    try {
      await accounts.insertOne({
        _id: ownerEmail,
        role: 'owner',
        revision: 1,
        passwordHash,
        createdAt: new Date(),
      });
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000)
        throw error;
      console.log(
        'Studio account was provisioned concurrently. No changes made.',
      );
      return;
    }
    const verified = await accounts.findOne(
      { _id: ownerEmail, role: 'owner', revision: 1, passwordHash },
      { projection: { _id: 1 } },
    );
    if (!verified)
      throw new Error(
        'Owner creation could not be verified. Run the status command.',
      );
    console.log('Studio Owner created and verified in MongoDB.');
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  if (
    error instanceof MongoServerError ||
    (error instanceof Error && /^Mongo/.test(error.name))
  ) {
    console.error(
      'MongoDB could not complete the owner command. Check the backend database configuration.',
    );
  } else {
    // Never display unexpected error details that could include connection configuration.
    console.error(
      error instanceof Error &&
        error.name === 'Error' &&
        /^(Run this command|Password|Passwords|Use at least|Usage:|No Studio Owner|Account changed|Owner creation)/.test(
          error.message,
        )
        ? error.message
        : 'The Studio Owner command failed. Check the backend configuration.',
    );
  }
  process.exitCode = 1;
});
