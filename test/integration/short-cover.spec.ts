import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { probeVideo } from '../../src/stage0/probe.js';
import { runStreamPass } from '../../src/stage3/streamSampler.js';
import { runStreamCall } from '../../src/tool/streamCall.js';
import { makeSlot, STANDARD_INTENT, streamOptions, streamCallOptions } from './helpers.js';

it('keeps cover eligibility per video but packet IDs per session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-session-'));
  try {
    const ids: number[] = [];
    for (const rate of [12, 24, 60]) {
      const path = join(dir, `clip-${rate}.mp4`);
      execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i',
        `color=blue:size=320x180:rate=${rate}`, '-frames:v', '2', '-c:v', 'libx264', path]);
      const probe = await probeVideo(path, { ffprobePath: 'ffprobe' });
      const read = () => runStreamCall(path, probe, {}, dir, streamCallOptions());
      const first = await read();
      await first.commit();
      expect(first.packets, `${rate} fps`).toHaveLength(1);
      expect(first.packets[0]!.packet.triggerPath).toBe('DETERMINISTIC');
      expect(first.hintLines.join(' ')).toContain('Fallback sample');
      expect(first.telemetry.ffmpegSpawns).toHaveLength(1);
      ids.push(first.packets[0]!.packet.packetId);
      const next = await read();
      await next.commit();
      expect(next.telemetry.framesDecoded, `${rate} fps replay`).toBe(0);
    }
    expect(ids).toEqual([1, 2, 3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('returns a short clip cover at EOF once, within the image budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-short-'));
  try {
    const path = join(dir, 'short.mp4');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i',
      'testsrc2=size=320x180:rate=12', '-t', '3', '-c:v', 'libx264', path]);
    const probe = await probeVideo(path, { ffprobePath: 'ffprobe' });
    const slot = await makeSlot(path);
    const first = await runStreamPass(path, probe, STANDARD_INTENT, slot.cursor, streamOptions({ maxTokensBudget: 274 }));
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
