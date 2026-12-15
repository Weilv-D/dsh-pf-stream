import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

it('uses the live DSH locale when a bundle translation is missing', () => {
  let active = 'zh';
  const locale = { getSnapshot: () => ({ active }), bind: () => (key: string) => key };
  const slots = new Map<string, { inject(): { t(key: string): string } }>();
  const ctx = {
    get: () => locale,
    slots: {
      inject: (_: string, register: () => void) => register(),
      register: (opts: { name: string; inject(): { t(key: string): string } }) => slots.set(opts.name, opts),
    },
  };
  const load = (entry: { factory(require: () => object): { apply(context: typeof ctx): void } }) =>
    entry.factory(() => ({})).apply(ctx);
  runInNewContext(readFileSync(new URL('../../../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load } }, navigator: { language: 'en' },
  });
  for (const name of ['plugins.bundle.config', 'plugins.bundle.activation']) {
    const { t } = slots.get(name)!.inject();
    active = 'zh';
    expect(t('panelTitle')).toBe('语音识别与转写');
    active = 'ja';
    expect(t('panelTitle')).toBe('Speech recognition and transcription');
  }
});
