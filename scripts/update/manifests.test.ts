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

  it('follows a removal on one side and keeps additions on the other, a new top-level key last', () => {
    const ours = { ...base, dependencies: { a: '^1.0.0', b: '1.0.0', c: '^1.0.0' }, pnpm: { overrides: { z: '1' } } };
    const theirs = { ...base, dependencies: { c: '^1.0.0', d: '^3.0.0' } };

    const merged = JSON.parse(mergeManifest(text(base), text(ours), text(theirs))!);

    expect(merged.dependencies).toEqual({ b: '1.0.0', c: '^1.0.0', d: '^3.0.0' });
    expect(Object.keys(merged)).toEqual(['name', 'version', 'dependencies', 'engines', 'pnpm']);
  });

  it('declines a local key in a map whose order can matter', () => {
    const exports = { default: './a.js' };
    const ours = { ...base, exports: { node: './node.js', default: './a.js' } };
    const theirs = { ...base, exports: { default: './b.js' } };

    expect(mergeManifest(text({ ...base, exports }), text(ours), text(theirs))).toBeUndefined();
  });

  it('declines a local reorder of a map whose order can matter', () => {
    const exports = { default: './a.js', node: './node.js' };
    const ours = { ...base, exports: { node: './node.js', default: './a.js' } };
    const theirs = { ...base, exports: { default: './b.js', node: './node.js' } };

    expect(mergeManifest(text({ ...base, exports }), text(ours), text(theirs))).toBeUndefined();
  });

  it('declines keys both sides added to a map whose order can matter', () => {
    const ours = { ...base, exports: { default: './fallback.js' } };
    const theirs = { ...base, exports: { node: './node.js' } };

    expect(mergeManifest(text({ ...base, exports: {} }), text(ours), text(theirs))).toBeUndefined();
  });

  it('declines when a merge would change which listing of a package wins', () => {
    const twice = { ...base, optionalDependencies: { x: '2' }, dependencies: { ...base.dependencies, x: '1' } };
    const ours = { ...twice, optionalDependencies: {} };
    const theirs = { ...twice, dependencies: { ...base.dependencies, x: '3' } };

    expect(mergeManifest(text(twice), text(ours), text(theirs))).toBeUndefined();
  });

  it('declines when each side drops a different listing of one package', () => {
    const both = { ...base, devDependencies: { x: '1', y: '1' }, peerDependencies: { x: '1', z: '1' } };
    const ours = { ...both, devDependencies: { y: '1' } };
    const theirs = { ...both, peerDependencies: { z: '1' } };

    expect(mergeManifest(text(both), text(ours), text(theirs))).toBeUndefined();
  });

  it('declines when the sides list one package in different dependency sections', () => {
    const ours = { ...base, dependencies: { a: '^1.0.0', c: '^1.0.0', foo: '1.0.0' } };
    const theirs = { ...base, optionalDependencies: { foo: '2.0.0' } };

    expect(mergeManifest(text(base), text(ours), text(theirs))).toBeUndefined();
  });

  it.each([
    ['both sides changed one dependency differently', { a: '^2.0.0', c: '^1.0.0' }, { a: '^1.1.0', c: '^1.0.0' }],
    ['one side removed a dependency the other changed', { c: '^1.0.0' }, { a: '^1.1.0', c: '^1.0.0' }],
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
