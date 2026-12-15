import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { probeVideo } from '../../src/stage0/probe.js';
import { runStreamPass } from '../../src/stage3/streamSampler.js';
import { makeSlot, STANDARD_INTENT, streamOptions } from './helpers.js';

it('returns a short clip cover at EOF once, within the image budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-short-'));
  try {
    const path = join(dir, 'short.mp4');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=320x180:rate=12', '-t', '3', '-c:v', 'libx264', path]);
    const probe = await probeVideo(path, { ffprobePath: 'ffprobe' });
    const slot = await makeSlot(path);
    const first = await runStreamPass(path, probe, STANDARD_INTENT, slot.cursor, streamOptions());
    expect(first.packets).toHaveLength(1);
    expect(first.telemetry.stopReason).toBe('end_of_stream');
    const again = await runStreamPass(path, probe, STANDARD_INTENT, first.nextCursor,
      streamOptions({ windowStartMs: first.nextCursor.lastConsumedPtsMs, packetIdStart: 2 }));
    expect(again.packets).toHaveLength(0);
    const limited = await runStreamPass(path, probe, STANDARD_INTENT, slot.cursor,
      streamOptions({ maxTokensBudget: 273 }));
    expect(limited.packets).toHaveLength(0);
    expect(limited.telemetry.stopReason).toBe('budget_tokens');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
