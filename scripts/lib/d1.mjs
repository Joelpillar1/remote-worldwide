/**
 * Reads and writes the D1 database through the Wrangler CLI.
 * Keeps the crawler free of API tokens: it uses the login Wrangler already has.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);

export const DATABASE = process.env.D1_DATABASE ?? 'remote-worldwide';

function wranglerArgs(target, extra) {
  return ['wrangler', 'd1', 'execute', DATABASE, target, ...extra];
}

function parseJson(stdout) {
  const start = stdout.indexOf('[');
  if (start === -1) throw new Error(`No JSON in Wrangler output:\n${stdout.slice(0, 500)}`);
  const parsed = JSON.parse(stdout.slice(start));
  return Array.isArray(parsed) ? parsed : [parsed];
}

export function connect(target = '--remote') {
  if (target !== '--local' && target !== '--remote') {
    throw new Error(`Unknown target: ${target}. Use --local or --remote.`);
  }

  async function query(sql) {
    const { stdout } = await exec('npx', wranglerArgs(target, ['--json', '--command', sql]), {
      maxBuffer: 128 * 1024 * 1024,
      env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
    });
    const result = parseJson(stdout)[0];
    if (result?.success === false) {
      throw new Error(`D1 error: ${result.error ?? 'unknown'}\n${sql.slice(0, 300)}`);
    }
    return result?.results ?? [];
  }

  async function run(sql) {
    const dir = await mkdtemp(join(tmpdir(), 'rw-sql-'));
    const file = join(dir, 'batch.sql');
    try {
      await writeFile(file, sql, 'utf8');
      const { stdout, stderr } = await exec(
        'npx',
        wranglerArgs(target, ['--file', file, '--yes']),
        {
          maxBuffer: 256 * 1024 * 1024,
          env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
        },
      );
      if (/ERROR|Error:/.test(stderr)) throw new Error(stderr.slice(0, 1200));
      return stdout;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  return { query, run, target };
}

/** Quote a value for safe use in a SQL statement. */
export function sql(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  return `'${String(value).replace(/'/g, "''")}'`;
}
