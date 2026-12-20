import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

/** A file written to a temporary directory; `remove()` deletes the directory. */
export interface VideoFixture {
  path: string;
  bytes: Buffer;
  remove(): Promise<void>;
}

const FIXTURE_DURATION_SECONDS = 5;
const FIXTURE_WIDTH = 640;
const FIXTURE_HEIGHT = 360;
const FIXTURE_FRAME_RATE = 25;

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`ffmpeg exited with ${code}: ${stderr.trim()}`));
      }
    });
  });
}

async function createFixtureDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'streamtube-e2e-fixture-'));
}

/**
 * H.264/AAC MP4 generated with `ffmpeg -f lavfi`. The picture is random noise
 * so the encoder cannot compress it: the file comes out above 10 MiB and needs
 * several 5 MiB parts. Nothing binary is versioned in the repository.
 */
export async function createMp4Fixture(): Promise<VideoFixture> {
  const dir = await createFixtureDir();
  const path = join(dir, 'fixture.mp4');
  await runFfmpeg([
    '-nostdin',
    '-hide_banner',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `nullsrc=s=${FIXTURE_WIDTH}x${FIXTURE_HEIGHT}:r=${FIXTURE_FRAME_RATE}:d=${FIXTURE_DURATION_SECONDS},geq=lum='random(1)*255':cb=128:cr=128`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:duration=${FIXTURE_DURATION_SECONDS}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    '18',
    '-c:a',
    'aac',
    '-shortest',
    path,
  ]);
  return {
    path,
    bytes: await readFile(path),
    remove: () => rm(dir, { recursive: true, force: true }),
  };
}

/** Random bytes with an `.mp4` name: no container `ffprobe` can read. */
export async function createUnreadableFixture(
  sizeBytes: number,
): Promise<VideoFixture> {
  const dir = await createFixtureDir();
  const path = join(dir, 'unreadable.mp4');
  const bytes = randomBytes(sizeBytes);
  await writeFile(path, bytes);
  return {
    path,
    bytes,
    remove: () => rm(dir, { recursive: true, force: true }),
  };
}
