import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function sampleProcessTree() {
  const { stdout } = await exec('ps', ['-axo', 'pid=,ppid=,rss=,%cpu=']);
  const rows = stdout
    .trim()
    .split('\n')
    .map((line) => {
      const [pid, parent, rssKiB, cpu] = line.trim().split(/\s+/).map(Number);
      return { pid, parent, rssKiB, cpu };
    });
  const tree = new Set([process.pid]);
  let size = 0;
  while (size !== tree.size) {
    size = tree.size;
    for (const row of rows) if (tree.has(row.parent)) tree.add(row.pid);
  }
  const included = rows.filter(({ pid }) => tree.has(pid));
  return {
    rssMiB: Math.round(
      included.reduce((sum, row) => sum + row.rssKiB, 0) / 1024,
    ),
    cpuPercent: Math.round(included.reduce((sum, row) => sum + row.cpu, 0)),
    processes: included.length,
  };
}
