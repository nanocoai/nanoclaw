import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HOOK_EVENTS, type HookEvent } from '../plugin-hooks-config.generated.js';
import type { LoadedHook } from '../plugin-hooks/load.js';

/** Real hook scripts of one plugin, each writing down what it was given before it answers. */
export class HookFixture {
  readonly root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-hooks-'));
  readonly hooks: LoadedHook[] = [];

  /** `body` is shell; `$input` holds the event as JSON. */
  add(event: HookEvent, body = ''): this {
    const name = `${this.hooks.length}-${event}`;
    const file = path.join(this.root, name);
    fs.writeFileSync(file, `#!/bin/sh\ninput=$(cat)\nprintf '%s\\n' "$input" >> "${file}.log"\n${body}\n`, {
      mode: 0o755,
    });
    const pluginData = path.join(this.root, 'data');
    this.hooks.push({
      plugin: 'guard',
      event,
      command: `./${name}`,
      file,
      args: [],
      pluginRoot: this.root,
      pluginData,
    });
    return this;
  }

  /** Every input the hooks of `event` received. */
  inputs(event: HookEvent): Record<string, unknown>[] {
    return (
      this.hooks
        .filter((hook) => hook.event === event && fs.existsSync(`${hook.file}.log`))
        // Whole lines only: a hook may be writing its line right now.
        .flatMap((hook) => fs.readFileSync(`${hook.file}.log`, 'utf8').split('\n').slice(0, -1))
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    );
  }

  sessionIds(): Set<unknown> {
    return new Set(HOOK_EVENTS.flatMap((event) => this.inputs(event)).map((input) => input.session_id));
  }

  remove(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

/** Shell that answers with `answer` when the input contains `text`. */
export function when(text: string, answer: object): string {
  return `case "$input" in *${text}*) printf '%s' '${JSON.stringify(answer)}';; esac`;
}
