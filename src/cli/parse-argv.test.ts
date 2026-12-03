import { describe, expect, it } from 'vitest';

import { parseArgv } from './parse-argv.js';

describe('parseArgv', () => {
  it('reads --name value as a flag with a value', () => {
    expect(parseArgv(['groups', 'restart', '--id', 'ag1', '--rebuild', 'true'])).toEqual({
      command: 'groups-restart',
      args: { id: 'ag1', rebuild: 'true' },
      json: false,
      stdinJson: false,
    });
  });

  it('reads --name=value the same as --name value', () => {
    expect(parseArgv(['groups', 'restart', '--id=ag1', '--rebuild=true'])).toEqual({
      command: 'groups-restart',
      args: { id: 'ag1', rebuild: 'true' },
      json: false,
      stdinJson: false,
    });
  });

  it('splits on the first = only, so the value keeps its own =', () => {
    expect(parseArgv(['tasks', 'create', '--prompt=a=b', '--cron=0 9 * * *']).args).toEqual({
      prompt: 'a=b',
      cron: '0 9 * * *',
    });
  });

  it('keeps an empty value after = as an empty string', () => {
    expect(parseArgv(['groups', 'update', '--name=']).args).toEqual({ name: '' });
  });

  it('does not take the next token as the value of a --name=value flag', () => {
    expect(parseArgv(['groups', 'get', '--id=ag1', 'extra'])).toMatchObject({
      command: 'groups-get-extra',
      args: { id: 'ag1' },
    });
  });

  it('still reads a bare flag before another flag as true', () => {
    expect(parseArgv(['groups', 'config', 'add-mount', '--ro', '--id=ag1']).args).toEqual({ ro: true, id: 'ag1' });
  });
});
