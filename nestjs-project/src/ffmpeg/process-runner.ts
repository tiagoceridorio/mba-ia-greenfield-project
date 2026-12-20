import { spawn } from 'child_process';
import { STDERR_BUFFER_BYTES, STDERR_TAIL_LINES } from './ffmpeg.constants';

export interface RunProcessOptions {
  signal?: AbortSignal;
}

export interface ProcessResult {
  stdout: string;
  stderr: string;
}

/** The process ran but did not exit with code 0. */
export class ProcessFailedError extends Error {
  constructor(
    readonly command: string,
    readonly exitCode: number | null,
    readonly exitSignal: NodeJS.Signals | null,
    readonly stderr: string,
  ) {
    const status =
      exitCode !== null ? `code ${exitCode}` : `signal ${exitSignal}`;
    super(`${command} exited with ${status}: ${stderr}`);
    this.name = 'ProcessFailedError';
  }
}

/** The caller aborted the signal; the process was killed. */
export class ProcessAbortedError extends Error {
  constructor(readonly command: string) {
    super(`${command} aborted`);
    this.name = 'AbortError';
  }
}

function tailLines(text: string): string {
  return text.trimEnd().split('\n').slice(-STDERR_TAIL_LINES).join('\n');
}

/**
 * Runs `command` without a shell, collecting stdout and the tail of stderr.
 * Aborting `signal` kills the process with SIGKILL; the promise rejects with
 * an `AbortError` only after the process has exited.
 */
export async function runProcess(
  command: string,
  args: readonly string[],
  { signal }: RunProcessOptions = {},
): Promise<ProcessResult> {
  if (signal?.aborted) {
    throw new ProcessAbortedError(command);
  }

  return new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    let stderr = '';
    let aborted = false;
    let settled = false;

    const onAbort = (): void => {
      aborted = true;
      child.kill('SIGKILL');
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      action();
    };

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_BUFFER_BYTES);
    });

    child.on('error', (error) => settle(() => reject(error)));
    child.on('close', (exitCode, exitSignal) => {
      settle(() => {
        if (aborted) {
          reject(new ProcessAbortedError(command));
        } else if (exitCode === 0) {
          resolve({
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: tailLines(stderr),
          });
        } else {
          reject(
            new ProcessFailedError(
              command,
              exitCode,
              exitSignal,
              tailLines(stderr),
            ),
          );
        }
      });
    });
  });
}
