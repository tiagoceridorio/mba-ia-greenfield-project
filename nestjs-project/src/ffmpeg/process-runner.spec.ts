import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { STDERR_TAIL_LINES } from './ffmpeg.constants';
import { ProcessFailedError, runProcess } from './process-runner';

const NODE = process.execPath;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const content = await readFile(path, 'utf8');
      if (content !== '') return content;
    } catch {
      // not written yet
    }
    await sleep(20);
  }
  throw new Error(`${path} was never written`);
}

describe('runProcess', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'process-runner-'));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('should resolve with stdout when the process exits with 0', async () => {
    const result = await runProcess(NODE, [
      '-e',
      'process.stdout.write(JSON.stringify({ ok: true }))',
    ]);

    expect(JSON.parse(result.stdout)).toEqual({ ok: true });
  });

  it('should pass arguments without a shell', async () => {
    const result = await runProcess(NODE, [
      '-e',
      'process.stdout.write(process.argv[1])',
      '$(echo injected); rm -rf /',
    ]);

    expect(result.stdout).toBe('$(echo injected); rm -rf /');
  });

  it('should reject with ProcessFailedError carrying the exit code and stderr', async () => {
    const promise = runProcess(NODE, [
      '-e',
      'process.stderr.write("Invalid data found\\n"); process.exit(3)',
    ]);

    await expect(promise).rejects.toBeInstanceOf(ProcessFailedError);
    await expect(promise).rejects.toMatchObject({
      exitCode: 3,
      stderr: 'Invalid data found',
    });
  });

  it('should keep only the last stderr lines', async () => {
    const promise = runProcess(NODE, [
      '-e',
      'for (let i = 1; i <= 50; i++) console.error("line " + i); process.exit(1)',
    ]);

    const error = (await promise.catch(
      (e: unknown) => e,
    )) as ProcessFailedError;
    const lines = error.stderr.split('\n');
    expect(lines).toHaveLength(STDERR_TAIL_LINES);
    expect(lines[lines.length - 1]).toBe('line 50');
  });

  it('should reject when the command does not exist', async () => {
    await expect(
      runProcess('streamtube-missing-binary', []),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('should kill the process and reject with AbortError when the signal aborts', async () => {
    const pidFile = join(workDir, 'pid');
    const controller = new AbortController();
    const promise = runProcess(
      NODE,
      [
        '-e',
        `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`,
      ],
      { signal: controller.signal },
    );
    const pid = Number(await waitForFile(pidFile));

    const startedAt = Date.now();
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(isAlive(pid)).toBe(false);
  });

  it('should reject with AbortError without spawning when the signal is already aborted', async () => {
    const marker = join(workDir, 'spawned');
    const controller = new AbortController();
    controller.abort();

    await expect(
      runProcess(
        NODE,
        ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`],
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await sleep(200);
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
