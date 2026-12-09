import { describe, expect, it } from 'vitest';
import { parser } from './parser';

describe('option values that start with a dash', () => {
  const build = () =>
    parser()
      .option('grep', { type: 'string', alias: ['g'] })
      .option('offset', { type: 'number', alias: ['o'] })
      .option('nums', { type: 'array', items: 'number' })
      .option('id', {
        type: 'oneOf',
        valueTypes: [{ type: 'number' }, { type: 'string' }],
      })
      .option('db', {
        type: 'object',
        properties: { host: { type: 'string' } },
      });

  it.each([
    [['--offset=-5'], { offset: -5 }],
    [['--offset', '-5'], { offset: -5 }],
    [['-o', '-5'], { offset: -5 }],
    [['-o-5'], { offset: -5 }],
    [['--grep=-foo'], { grep: '-foo' }],
    [['--grep=--foo'], { grep: '--foo' }],
    [['-g-foo'], { grep: '-foo' }],
    [['-g=-foo'], { grep: '-foo' }],
    [['--nums=-1'], { nums: [-1] }],
    [['--nums=-1', '2'], { nums: [-1, 2] }],
    [['--db.host=-h'], { db: { host: '-h' } }],
    [['--id=-5'], { id: -5 }],
    [['--id=-foo'], { id: '-foo' }],
  ])('parses %j', (argv, expected) => {
    expect(build().parse(argv)).toEqual({ ...expected, unmatched: [] });
  });

  it('still treats a detached dash token as the next flag for strings', () => {
    expect(() => build().parse(['--grep', '-o', '5'])).toThrow(
      'Expected a value for grep'
    );
  });

  it('still treats a detached non-numeric dash token as the next flag for numbers', () => {
    expect(() => build().parse(['--offset', '-g', 'x'])).toThrow(
      'Expected a value for offset'
    );
  });
});
