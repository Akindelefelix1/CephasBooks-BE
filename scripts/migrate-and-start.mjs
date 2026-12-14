import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const maxAttempts = 6;
const retryDelayMs = 15_000;
const knownBomMigrationFailure = '20261214150000_retire_custom_roles';
const prismaExecutable = join(
  process.cwd(),
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'prisma.cmd' : 'prisma',
);

function run(command, args, captureOutput = false, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: captureOutput ? ['inherit', 'pipe', 'pipe'] : 'inherit',
    });
    let output = '';
    if (captureOutput) {
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString();
        output += text;
        process.stdout.write(text);
      });
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        output += text;
        process.stderr.write(text);
      });
    }
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code: code ?? 1, signal, output }));
  });
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function assertMigrationSqlHasNoBom() {
  const migrationsDirectory = join(process.cwd(), 'prisma', 'migrations');
  const entries = await readdir(migrationsDirectory, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const migrationPath = join(migrationsDirectory, entry.name, 'migration.sql');
    let contents;
    try {
      contents = await readFile(migrationPath);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
      throw error;
    }
    if (contents.length >= 3 && contents[0] === 0xef && contents[1] === 0xbb && contents[2] === 0xbf)
      throw new Error(`Migration SQL ${entry.name}/migration.sql starts with a UTF-8 BOM. Save it as UTF-8 without BOM before deploying.`);
  }
}

function migrationDatabaseUrl() {
  if (process.env.DIRECT_URL) return process.env.DIRECT_URL;
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required to run migrations.');

  const url = new URL(process.env.DATABASE_URL);
  if (url.hostname.includes('-pooler')) {
    url.hostname = url.hostname.replace(/-pooler(?=\.|$)/, '');
    console.warn('DIRECT_URL is not set; using the unpooled Neon endpoint for migrations.');
    return url.toString();
  }
  return process.env.DATABASE_URL;
}

async function deployMigrations() {
  await assertMigrationSqlHasNoBom();
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    console.log(`Running database migrations (attempt ${attempt}/${maxAttempts})...`);
    const migrationEnv = { ...process.env, DATABASE_URL: migrationDatabaseUrl() };
    let result = await run(prismaExecutable, ['migrate', 'deploy'], true, migrationEnv);
    if (
      result.code !== 0 &&
      result.output.includes('P3009') &&
      result.output.includes(knownBomMigrationFailure)
    ) {
      console.warn(
        `Recovering the known failed ${knownBomMigrationFailure} migration. Its previous deployment failed on a UTF-8 BOM before executing SQL; the corrected file is now BOM-free.`,
      );
      const recovery = await run(
        prismaExecutable,
        ['migrate', 'resolve', '--rolled-back', knownBomMigrationFailure],
        true,
        migrationEnv,
      );
      if (recovery.code !== 0) {
        console.warn('The migration may already have been recovered by another instance; retrying deploy.');
      }
      result = await run(prismaExecutable, ['migrate', 'deploy'], true, migrationEnv);
    }
    if (result.code === 0) return;

    const advisoryLockTimeout =
      result.output.includes('P1002') && result.output.includes('advisory lock');
    if (!advisoryLockTimeout || attempt === maxAttempts) {
      throw new Error(`Database migration failed with exit code ${result.code}.`);
    }

    console.warn(`Migration lock is held by another deploy; retrying in ${retryDelayMs / 1000}s.`);
    await wait(retryDelayMs);
  }
}

await deployMigrations();

const server = spawn(process.execPath, ['dist/main.js'], { env: process.env, stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => server.kill(signal));
}
const serverResult = await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.once('exit', (code, signal) => resolve({ code: code ?? 1, signal }));
});
if (serverResult.signal) console.error(`Server stopped by signal ${serverResult.signal}.`);
process.exitCode = serverResult.code;
