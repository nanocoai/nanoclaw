import { describe, expect, it } from 'vitest';

import { mergeManifest } from './manifests.js';

const text = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe('mergeManifest', () => {
  const base = { name: 'x', version: '1.0.0', dependencies: { a: '^1.0.0', c: '^1.0.0' }, engines: { node: '>=22' } };

  it("keeps upstream's bumps and the install's added dependency, sorted", () => {
    const ours = { ...base, dependencies: { a: '^1.0.0', b: '2.2.1', c: '^1.0.0' } };
    const theirs = { ...base, version: '1.1.0', dependencies: { a: '^1.1.0', c: '^1.1.0' } };

    expect(mergeManifest(text(base), text(ours), text(theirs))).toBe(
      text({ ...base, version: '1.1.0', dependencies: { a: '^1.1.0', b: '2.2.1', c: '^1.1.0' } }),
    );
  });

  it('keeps a dependency the install added to a list the base did not have', () => {
    const ours = { ...base, optionalDependencies: { o: '1.0.0' } };
    const theirs = { ...base, dependencies: { a: '^1.1.0', c: '^1.0.0' } };

    expect(mergeManifest(text(base), text(ours), text(theirs))).toBe(
      text({ ...theirs, optionalDependencies: { o: '1.0.0' } }),
    );
  });

  it('declines when the install changed anything besides adding dependencies', () => {
    const ours = { ...base, engines: { node: '>=24' }, dependencies: { a: '^1.0.0', b: '1.0.0', c: '^1.0.0' } };
    const theirs = { ...base, dependencies: { a: '^1.1.0', c: '^1.0.0' } };

    expect(mergeManifest(text(base), text(ours), text(theirs))).toBeUndefined();
  });

  it('declines when upstream lists a package the install added', () => {
    const ours = { ...base, dependencies: { a: '^1.0.0', c: '^1.0.0', foo: '1.0.0' } };
    const theirs = { ...base, optionalDependencies: { foo: '2.0.0' } };

    expect(mergeManifest(text(base), text(ours), text(theirs))).toBeUndefined();
  });

  it.each([
    ['the install changed a dependency', { a: '^2.0.0', b: '1.0.0', c: '^1.0.0' }, { a: '^1.0.0', c: '^1.1.0' }],
    ['the install removed a dependency', { b: '1.0.0', c: '^1.0.0' }, { a: '^1.0.0', c: '^1.1.0' }],
  ])('declines when %s', (_, ourDeps, theirDeps) => {
    const merged = mergeManifest(
      text(base),
      text({ ...base, dependencies: ourDeps }),
      text({ ...base, dependencies: theirDeps }),
    );

    expect(merged).toBeUndefined();
  });

  it('declines a side that is not valid JSON', () => {
    expect(mergeManifest(text(base), '<<<<<<< HEAD\n{}\n', text(base))).toBeUndefined();
  });

  it("declines when upstream's layout would not be kept", () => {
    const ours = { ...base, dependencies: { a: '^1.0.0', b: '1.0.0', c: '^1.0.0' } };
    const theirs = text({ ...base, version: '1.1.0' }).replace('"name": "x"', '"name":   "x"');

    expect(mergeManifest(text(base), text(ours), theirs)).toBeUndefined();
  });
});
