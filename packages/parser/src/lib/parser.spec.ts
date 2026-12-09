import { join } from 'path';
import {
  parser,
  UnknownArgumentError,
  UnknownOptionError,
  ValidationFailedError,
} from './parser';

import 'vitest';
import { afterEach, beforeEach, expect, describe, it } from 'vitest';
import {
  ConfigurationProvider,
  DefaultConfig,
} from './config-files/configuration-loader';
import { AggregateConfigProvider } from './config-files/aggregate-config-provider';
import { JsonFileConfigLoader } from './config-files/json-file-loader';
import {
  MemoryEnvironmentProvider,
  MemoryFileSystemProvider,
  getEnvironmentProvider,
  getFileSystemProvider,
  setEnvironmentProvider,
  setFileSystemProvider,
} from './environment-provider';

interface CustomMatchers<R = unknown> {
  toThrowAggregateErrorContaining: (...expected: Array<string | Error>) => R;
}

declare module 'vitest' {
  // eslint-disable-next-line @typescript-eslint/no-empty-interface
  interface Assertion<T = any> extends CustomMatchers<T> {}
  // eslint-disable-next-line @typescript-eslint/no-empty-interface
  interface AsymmetricMatchersContaining extends CustomMatchers {}
}

function makeMockConfigLoader<T>(config: Record<string, T>) {
  return {
    resolve: (file) => {
      const p = file.endsWith('.myclirc') ? file : join(file, '.myclirc');
      return config[p] ? p : undefined;
    },
    load: (file) => config[file],
  } as ConfigurationProvider<any>;
}

expect.extend({
  toThrowAggregateErrorContaining(
    received: () => void,
    ...expected: Array<string | Error>
  ) {
    try {
      received();
      return {
        pass: false,
        message: () => 'Expected function to throw an AggregateError',
      };
    } catch (e) {
      if (e instanceof AggregateError) {
        const errors = e.errors.map((m) => m.message);
        const pass = expected.every((e) => {
          if (typeof e === 'string') {
            return errors.some((error) => error.includes(e));
          } else {
            return errors.some((error) => error === e.message);
          }
        });
        return {
          pass,
          message: () =>
            pass ? '' : `Expected "${errors}" to contain "${expected}"`,
          actual: errors,
          expected,
        };
      }
      return {
        pass: false,
        message: () =>
          `Expected function to throw an AggregateError, but it threw ${e}`,
      };
    }
  },
});

describe('parser', () => {
  it('should work for string values', () => {
    expect(
      parser().option('foo', { type: 'string' }).parse(['--foo', 'bar'])
    ).toEqual({ foo: 'bar', unmatched: [] });
  });

  it('should work for number values', () => {
    expect(
      parser().option('foo', { type: 'number' }).parse(['--foo', '42'])
    ).toEqual({ foo: 42, unmatched: [] });
  });

  it('should work for boolean values', () => {
    expect(
      parser().option('foo', { type: 'boolean' }).parse(['--foo', 'false'])
    ).toEqual({ foo: false, unmatched: [] });
  });

  it('should handle --boolean for boolean values', () => {
    expect(
      parser().option('foo', { type: 'boolean' }).parse(['--foo'])
    ).toEqual({ foo: true, unmatched: [] });
  });

  it('should handle --no-boolean for boolean values', () => {
    expect(
      parser().option('foo', { type: 'boolean' }).parse(['--no-foo'])
    ).toEqual({ foo: false, unmatched: [] });
  });

  it('should work for multiple values', () => {
    expect(
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .option('baz', { type: 'boolean' })
        .option('qux', { type: 'string' })
        .parse([
          '--foo',
          'hello',
          '--bar',
          '42',
          '--baz',
          'true',
          '--qux',
          'world',
        ])
    ).toEqual({
      foo: 'hello',
      bar: 42,
      baz: true,
      qux: 'world',
      unmatched: [],
    });
  });

  it('should handle space separated arrays', () => {
    expect(
      parser()
        .option('foo', { type: 'array', items: 'string' })
        .parse(['--foo', 'hello', 'world'])
    ).toEqual({ foo: ['hello', 'world'], unmatched: [] });
  });

  it('should handle comma separated arrays', () => {
    expect(
      parser()
        .option('foo', { type: 'array', items: 'string' })
        .parse(['--foo', 'hello,world'])
    ).toEqual({ foo: ['hello', 'world'], unmatched: [] });
  });

  it('should handle arrays passed as multiple arguments', () => {
    expect(
      parser()
        .option('foo', { type: 'array', items: 'string' })
        .parse(['--foo', 'hello', '--foo', 'world'])
    ).toEqual({ foo: ['hello', 'world'], unmatched: [] });
  });

  it('should keep earlier values when a repeated array value is comma separated', () => {
    expect(
      parser()
        .option('foo', { type: 'array', items: 'string' })
        .parse(['--foo', 'a=1', '--foo', 'b=2,c=3'])
    ).toEqual({ foo: ['a=1', 'b=2', 'c=3'], unmatched: [] });
  });

  it('should handle space separated number arrays', () => {
    expect(
      parser()
        .option('foo', { type: 'array', items: 'number' })
        .parse(['--foo', '1', '2'])
    ).toEqual({ foo: [1, 2], unmatched: [] });
  });

  it('should handle multiple arrays', () => {
    expect(
      parser()
        .option('foo', { type: 'array', items: 'string' })
        .option('bar', { type: 'array', items: 'number' })
        .parse(['--foo', 'hello', 'world', '--bar', '1', '2'])
    ).toEqual({ foo: ['hello', 'world'], bar: [1, 2], unmatched: [] });
  });

  it('should handle positional arguments', () => {
    expect(
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .option('baz', { type: 'boolean' })
        .option('qux', { type: 'string' })
        .positional('quux', { type: 'string' })
        .positional('corge', { type: 'number' })
        .parse(['--foo', 'hello', '--bar', '42', '--baz', 'true', 'world', '1'])
    ).toEqual({
      foo: 'hello',
      bar: 42,
      baz: true,
      quux: 'world',
      corge: 1,
      unmatched: [],
    });
  });

  it('should be able to parse positional arguments without options', () => {
    expect(
      parser()
        .positional('foo', { type: 'string' })
        .positional('bar', { type: 'number' })
        .positional('baz', { type: 'string' })
        .parse([
          'The meaning of life is',
          '--bar',
          '42',
          'to be',
          'or not to be',
        ])
    ).toMatchInlineSnapshot(`
      {
        "bar": 42,
        "baz": "to be",
        "foo": "The meaning of life is",
        "unmatched": [
          "or not to be",
        ],
      }
    `);
  });

  it('should collect unmatched arguments', () => {
    expect(
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .parse(['--foo', 'hello', 'world', '--bar', '42', '--baz', 'true'])
    ).toEqual({ foo: 'hello', bar: 42, unmatched: ['world', '--baz', 'true'] });
  });

  it('should keep parsing after an empty-string argument', () => {
    expect(
      parser().option('token', { type: 'string' }).parse(['', '--token', 'abc'])
    ).toEqual({ token: 'abc', unmatched: [''] });
  });

  it('should match an empty-string argument to a positional', () => {
    expect(
      parser()
        .positional('name', { type: 'string' })
        .option('token', { type: 'string' })
        .parse(['', '--token', 'abc'])
    ).toEqual({ name: '', token: 'abc', unmatched: [] });
  });

  it('should have correct typings', () => {
    const parsed = parser()
      .option('foo', {
        type: 'string',
        default: 'hello',
        choices: ['hello'],
      })
      .option('bar', { type: 'number', required: true })
      .option('baz', { type: 'boolean' })
      .option('bam', { type: 'array', items: 'string' })
      .option('qux', { type: 'array', items: 'number', default: [1] })
      .option('env', {
        type: 'object',
        properties: {
          foo: {
            type: 'string',
          },
          bar: {
            type: 'boolean',
          },
        },
      })
      .parse([
        '--foo',
        'hello',
        '--bar',
        '42',
        '--baz',
        'true',
        '--bam',
        'world',
        '--qux',
        '1',
        '2',
        '--env.foo=foo',
        '--env.bar',
      ]);

    // The following lines should not throw type errors.
    parsed.foo?.charAt(0);
    // Bar is required, so it can't be undefined
    parsed.bar.toFixed();
    parsed.baz?.valueOf();
    // @ts-expect-error Bam is not required, so it can be undefined.
    parsed.bam.join('');
    // Bam doesn't error if we use ?.
    parsed.bam?.join('');
    // Qux is not required, but it has a default value, so it can't be undefined
    parsed.qux.reduce((acc, val) => acc + val, 0);
    parsed.env?.foo?.charAt(0);
    parsed.env?.bar?.valueOf();
  });

  it('should allow customizing unmatched parser', () => {
    expect(
      parser({
        unmatchedParser: () => true,
      })
        .option('foo', { type: 'string' })
        .parse(['--foo', 'hello', 'world', '--bar', '42', '--baz', 'true'])
    ).toEqual({
      foo: 'hello',
      // The unmatched parser should have handled the arguments, so nothing should be unmatched
      unmatched: [],
    });
  });

  it('should throw error in strict mode when unmatched arguments are present', () => {
    expect(() =>
      parser({ strict: true })
        .option('foo', { type: 'string' })
        .parse(['--foo', 'hello', 'world'])
    ).toThrowAggregateErrorContaining('Unknown argument: world');
  });

  it('should throw error in strict mode for unmatched flags', () => {
    expect(() =>
      parser({ strict: true })
        .option('foo', { type: 'string' })
        .parse(['--foo', 'hello', '--bar', '42'])
    ).toThrowAggregateErrorContaining(
      'Unknown argument: --bar',
      'Unknown argument: 42'
    );
  });

  it('should attach suggested options to unknown flags in strict mode', () => {
    try {
      parser({ strict: true })
        .option('port', { type: 'number', alias: ['p'] })
        .parse(['--prt']);
      expect.unreachable('expected parse to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationFailedError);
      const typed = error as ValidationFailedError<any>;
      expect(typed.errors[0]).toBeInstanceOf(UnknownOptionError);
      expect(typed.errors[0]).toMatchObject({
        input: '--prt',
        suggestedOptions: ['--port'],
      });
    }
  });

  it('should throw typed unknown argument errors for unmatched positionals in strict mode', () => {
    try {
      parser({ strict: true })
        .option('foo', { type: 'string' })
        .parse(['--foo', 'hello', 'world']);
      expect.unreachable('expected parse to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationFailedError);
      const typed = error as ValidationFailedError<any>;
      expect(typed.errors[0]).toBeInstanceOf(UnknownArgumentError);
      expect(typed.errors[0]).toMatchObject({
        input: 'world',
        suggestions: [],
      });
    }
  });

  it('should not throw error in strict mode when all arguments are matched', () => {
    expect(
      parser({ strict: true })
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .parse(['--foo', 'hello', '--bar', '42'])
    ).toEqual({ foo: 'hello', bar: 42, unmatched: [] });
  });

  it('should allow strict mode to be disabled (default behavior)', () => {
    expect(
      parser({ strict: false })
        .option('foo', { type: 'string' })
        .parse(['--foo', 'hello', 'world'])
    ).toEqual({ foo: 'hello', unmatched: ['world'] });
  });

  it('should allow enabling strict mode via .strict() method', () => {
    expect(() =>
      parser()
        .option('foo', { type: 'string' })
        .strict()
        .parse(['--foo', 'hello', 'world'])
    ).toThrowAggregateErrorContaining('Unknown argument: world');
  });

  it('should allow disabling strict mode via .strict(false) method', () => {
    expect(
      parser({ strict: true })
        .option('foo', { type: 'string' })
        .strict(false)
        .parse(['--foo', 'hello', 'world'])
    ).toEqual({ foo: 'hello', unmatched: ['world'] });
  });

  it('should skip required validation when validate is false', () => {
    expect(
      parser({ validate: false })
        .option('foo', { type: 'string', required: true })
        .parse([])
    ).toEqual({ foo: undefined, unmatched: [] });
  });

  it('should still apply defaults when validate is false', () => {
    expect(
      parser({ validate: false })
        .option('foo', { type: 'string', default: 'bar' })
        .option('count', { type: 'number', required: true })
        .parse([])
    ).toEqual({ foo: 'bar', count: undefined, unmatched: [] });
  });

  it('should validate required options by default', () => {
    expect(() =>
      parser().option('foo', { type: 'string', required: true }).parse([])
    ).toThrowAggregateErrorContaining('Missing required option foo');
  });

  it('should have correct types with coerce', () => {
    const parsed = parser()
      .option('foo', { type: 'string', coerce: (s) => Number(s) })
      .option('bar', { type: 'number', coerce: (n) => n.toFixed() })
      .parse(['--foo', 'hello', '--bar', '42']);

    // The following line should not throw a type error.
    // Foo was coerced to a number
    parsed.foo?.toFixed();
    // Bar was coerced to a string
    parsed.bar?.substring(4);

    expect(typeof parsed.foo).toBe('number');
    expect(typeof parsed.bar).toBe('string');
  });

  it('should accept aliases', () => {
    expect(
      parser()
        .option('foo', { type: 'string', alias: ['f'] })
        .option('bar', { type: 'number', alias: ['b'] })
        .option('baz', { type: 'boolean', alias: ['zax'] })
        .parse(['-f', 'hello', '-b', '42', '--zax'])
    ).toEqual({ foo: 'hello', bar: 42, baz: true, unmatched: [] });
  });

  it('should accept aliases declared as { name, hidden } objects', () => {
    const p = parser().option('foo', {
      type: 'string',
      alias: [{ name: 'f' }, { name: 'legacy', hidden: true }],
    });
    expect(p.parse(['--legacy', 'x'])).toEqual({ foo: 'x', unmatched: [] });
    expect(p.parse(['-f', 'y'])).toEqual({ foo: 'y', unmatched: [] });
    // Internal config flattens aliases to strings; hidden aliases are tracked
    // separately so help/docs can omit them.
    expect(p.configuredOptions.foo.alias).toEqual(['f', 'legacy']);
    expect(p.configuredOptions.foo.hiddenAliases).toContain('legacy');
    expect(p.configuredOptions.foo.hiddenAliases).not.toContain('f');
  });

  it('should accept short flag groups', () => {
    expect(
      parser()
        .option('foo', { type: 'boolean', alias: ['f'] })
        .option('bar', { type: 'boolean', alias: ['b'] })
        .option('baz', { type: 'boolean', alias: ['z'] })
        .parse(['-fb'])
    ).toEqual({ foo: true, bar: true, unmatched: [] });
  });

  it('should support default values', () => {
    expect(
      parser()
        .option('foo', { type: 'string', default: 'hello' })
        .option('bar', { type: 'number', default: 42 })
        .option('baz', { type: 'boolean', default: true })
        .parse([])
    ).toEqual({ foo: 'hello', bar: 42, baz: true, unmatched: [] });
  });

  it('should not overwrite provided values with defaults', () => {
    expect(
      parser()
        .option('foo', { type: 'string', default: 'hello' })
        .option('bar', { type: 'number', default: 42 })
        .option('baz', { type: 'boolean', default: true })
        .option('qux', { type: 'string', default: 'world' })
        .parse(['--foo', 'world', '--bar', '1', '--baz', 'false'])
    ).toEqual({
      foo: 'world',
      bar: 1,
      baz: false,
      qux: 'world',
      unmatched: [],
    });
  });

  it('should support required options', () => {
    expect(() =>
      parser().option('foo', { type: 'string', required: true }).parse([])
    ).toThrowAggregateErrorContaining('Missing required option foo');
  });

  it('should support required positional arguments', () => {
    expect(() =>
      parser().positional('foo', { type: 'string', required: true }).parse([])
    ).toThrowAggregateErrorContaining('Missing required positional option foo');
  });

  it('should support custom validators', () => {
    expect(() =>
      parser()
        .option('foo', {
          type: 'string',
          validate: (s) => s === 'hello',
        })
        .parse(['--foo', 'world'])
    ).toThrowAggregateErrorContaining('Invalid value "world" for option foo');
  });

  it('should support custom positional argument validators', () => {
    expect(() =>
      parser()
        .positional('foo', {
          type: 'string',
          validate: (s) => s === 'hello',
        })
        .parse(['world'])
    ).toThrowAggregateErrorContaining(
      'Invalid value "world" for positional option foo'
    );
  });

  it('should support custom validators with custom error messages', () => {
    expect(() =>
      parser()
        .option('foo', {
          type: 'string',
          validate: (s) => {
            if (s !== 'hello') {
              return 'foo must be hello';
            }
            return true;
          },
        })
        .parse(['--foo', 'world'])
    ).toThrowAggregateErrorContaining('foo must be hello');
  });

  it('should provide `--` if passed', () => {
    expect(
      parser()
        .option('foo', { type: 'string' })
        .parse(['--foo', 'hello', 'world', '--', '--bar', '42'])
    ).toEqual({ foo: 'hello', unmatched: ['world'], '--': ['--bar', '42'] });
  });

  it('should support arg=value syntax', () => {
    expect(
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .parse(['--foo=hello', '--bar=42'])
    ).toEqual({ foo: 'hello', bar: 42, unmatched: [] });
  });

  it('should support camelCase or kebab-case options', () => {
    expect(
      parser()
        .option('foo-bar', { type: 'string' })
        .option('bazQux', { type: 'string' })
        .parse(['--fooBar', 'hello', '--baz-qux', 'world'])
    ).toEqual({ 'foo-bar': 'hello', bazQux: 'world', unmatched: [] });
  });

  describe('strip-dashed support', () => {
    it('should accept dashed flags for camelCase options', () => {
      expect(
        parser()
          .option('someFlag', { type: 'string' })
          .parse(['--some-flag', 'value'])
      ).toEqual({ someFlag: 'value', unmatched: [] });
    });

    it('should accept camelCase flags for camelCase options', () => {
      expect(
        parser()
          .option('someFlag', { type: 'string' })
          .parse(['--someFlag', 'value'])
      ).toEqual({ someFlag: 'value', unmatched: [] });
    });

    it('should accept dashed flags for dashed options', () => {
      expect(
        parser()
          .option('some-flag', { type: 'string' })
          .parse(['--some-flag', 'value'])
      ).toEqual({ 'some-flag': 'value', unmatched: [] });
    });

    it('should accept camelCase flags for dashed options', () => {
      expect(
        parser()
          .option('some-flag', { type: 'string' })
          .parse(['--someFlag', 'value'])
      ).toEqual({ 'some-flag': 'value', unmatched: [] });
    });

    it('should work with multiple words in camelCase', () => {
      expect(
        parser()
          .option('myLongOptionName', { type: 'string' })
          .parse(['--my-long-option-name', 'value'])
      ).toEqual({ myLongOptionName: 'value', unmatched: [] });
    });

    it('should work with multiple words in dashed', () => {
      expect(
        parser()
          .option('my-long-option-name', { type: 'string' })
          .parse(['--myLongOptionName', 'value'])
      ).toEqual({ 'my-long-option-name': 'value', unmatched: [] });
    });

    it('should work with boolean options', () => {
      expect(
        parser()
          .option('verboseMode', { type: 'boolean' })
          .parse(['--verbose-mode'])
      ).toEqual({ verboseMode: true, unmatched: [] });
    });

    it('should work with number options', () => {
      expect(
        parser()
          .option('maxCount', { type: 'number' })
          .parse(['--max-count', '42'])
      ).toEqual({ maxCount: 42, unmatched: [] });
    });

    it('should work with array options', () => {
      expect(
        parser()
          .option('fileNames', { type: 'array', items: 'string' })
          .parse(['--file-names', 'a.txt', 'b.txt'])
      ).toEqual({ fileNames: ['a.txt', 'b.txt'], unmatched: [] });
    });

    it('should work with negated boolean flags in camelCase', () => {
      expect(
        parser()
          .option('colorOutput', { type: 'boolean' })
          .parse(['--no-color-output'])
      ).toEqual({ colorOutput: false, unmatched: [] });
    });

    it('can be disabled with stripDashed option', () => {
      // When stripDashed is false, camelCase options won't accept dashed format
      expect(
        parser({ stripDashed: false })
          .option('someFlag', { type: 'string' })
          .parse(['--some-flag', 'value'])
      ).toEqual({ unmatched: ['--some-flag', 'value'] });

      // And dashed options won't accept camelCase format
      expect(
        parser({ stripDashed: false })
          .option('some-flag', { type: 'string' })
          .parse(['--someFlag', 'value'])
      ).toEqual({ unmatched: ['--someFlag', 'value'] });
    });

    it('is enabled by default', () => {
      // Default behavior should support both formats
      expect(
        parser()
          .option('someFlag', { type: 'string' })
          .parse(['--some-flag', 'value'])
      ).toEqual({ someFlag: 'value', unmatched: [] });

      expect(
        parser()
          .option('some-flag', { type: 'string' })
          .parse(['--someFlag', 'value'])
      ).toEqual({ 'some-flag': 'value', unmatched: [] });
    });
  });

  it('should support limiting option choices', () => {
    expect(() =>
      parser()
        .option('foo', { type: 'string', choices: ['hello', 'world'] })
        .option('bar', {
          type: 'array',
          items: 'string',
          choices: ['hello', 'world'],
        })
        .option('baz', { type: 'array', items: 'number', choices: [1, 2] })
        .parse([
          '--foo',
          'foo',
          '--bar',
          'hello',
          'world',
          '--baz',
          '1',
          '2',
          '3',
        ])
    ).toThrowAggregateErrorContaining(
      'Invalid value "foo" for option foo. Valid values are: hello, world',
      'Invalid value "1,2,3" for option baz. Valid values are: 1, 2'
    );
  });

  it('should support ignoring prefixing for specific options', async () => {
    await withEnv(
      {
        FOO: 'BAR',
        PREFIX_BAZ: 'QUX',
      },
      () => {
        expect(
          parser()
            .option('foo', {
              type: 'string',
              env: { key: 'foo', prefix: false },
            })
            .option('baz', { type: 'string', env: 'baz' })
            .env('PREFIX')
            .parse([])
        ).toEqual({ foo: 'BAR', baz: 'QUX', unmatched: [] });
      }
    );
  });

  it('should throw if conflicting options are set', () => {
    expect(() =>
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'string' })
        .conflicts('foo', 'bar')
        .parse(['--foo=a', '--bar=b'])
    ).toThrowAggregateErrorContaining('Provided option foo conflicts with bar');
  });

  describe('conflicts and implies with boolean options', () => {
    const conflicting = (aConfig: { default?: boolean } = {}) =>
      parser()
        .option('a', { type: 'boolean', ...aConfig })
        .option('b', { type: 'string' })
        .conflicts('a', 'b');

    const implying = (aConfig: { default?: boolean } = {}) =>
      parser()
        .option('a', { type: 'boolean', ...aConfig })
        .option('b', { type: 'string' })
        .implies('b', 'a');

    it('allows the conflicting option alone', () => {
      expect(conflicting().parse(['--b', 'x'])).toEqual({
        b: 'x',
        unmatched: [],
      });
    });

    it('throws when the boolean is true alongside the conflicting option', () => {
      expect(() =>
        conflicting().parse(['--a', '--b', 'x'])
      ).toThrowAggregateErrorContaining('Provided option a conflicts with b');
    });

    it('does not treat --no-a as conflicting', () => {
      expect(conflicting().parse(['--no-a', '--b', 'x'])).toEqual({
        a: false,
        b: 'x',
        unmatched: [],
      });
    });

    it('does not treat --a=false as conflicting', () => {
      expect(conflicting().parse(['--a=false', '--b', 'x'])).toEqual({
        a: false,
        b: 'x',
        unmatched: [],
      });
    });

    it('does not treat a false default as conflicting', () => {
      expect(conflicting({ default: false }).parse(['--b', 'x'])).toEqual({
        a: false,
        b: 'x',
        unmatched: [],
      });
    });

    it('throws when a boolean with a false default is passed as true', () => {
      expect(() =>
        conflicting({ default: false }).parse(['--a', '--b', 'x'])
      ).toThrowAggregateErrorContaining('Provided option a conflicts with b');
    });

    it('treats a defaulted non-boolean option as given', () => {
      expect(() =>
        parser()
          .option('a', { type: 'string', default: 'x' })
          .option('b', { type: 'string' })
          .conflicts('a', 'b')
          .parse(['--b', 'y'])
      ).toThrowAggregateErrorContaining('Provided option a conflicts with b');
    });

    it('throws when an implied boolean is missing', () => {
      expect(() =>
        implying().parse(['--b', 'x'])
      ).toThrowAggregateErrorContaining('If b is set, a is required.');
    });

    it('throws when an implied boolean is set to false', () => {
      expect(() =>
        implying().parse(['--b', 'x', '--no-a'])
      ).toThrowAggregateErrorContaining('If b is set, a is required.');
      expect(() =>
        implying().parse(['--b', 'x', '--a=false'])
      ).toThrowAggregateErrorContaining('If b is set, a is required.');
    });

    it('accepts an implied boolean set to true', () => {
      expect(implying().parse(['--b', 'x', '--a'])).toEqual({
        a: true,
        b: 'x',
        unmatched: [],
      });
    });
  });

  it('should read negated boolean options', () => {
    expect(
      parser()
        .option('foo', { type: 'boolean' })
        .option('bar', { type: 'boolean' })
        .parse(['--no-foo', '--bar'])
    ).toEqual({ foo: false, bar: true, unmatched: [] });
  });

  it('should work for simple object options', () => {
    expect(
      parser()
        .option('foo', {
          type: 'object',
          properties: {
            bar: {
              type: 'number',
            },
          },
        })
        .parse(['--foo.bar', '3'])
    ).toEqual({
      foo: { bar: 3 },
      unmatched: [],
    });
  });

  it('should work for nested object options', () => {
    const parsed = parser()
      .option('foo', {
        type: 'object',
        properties: {
          bar: {
            type: 'object',
            properties: {
              baz: {
                type: 'number',
              },
            },
          },
          qux: {
            type: 'number',
          },
          arr: {
            type: 'array',
            items: 'number',
          },
          blam: {
            type: 'string',
          },
        },
      })
      .parse([
        '--foo.bar.baz',
        '3',
        '--foo.qux',
        '4',
        '--foo.blam',
        '5',
        '--foo.arr',
        '1',
        '2',
        '3',
        '--some-bool',
      ]);
    expect(parsed).toMatchInlineSnapshot(`
      {
        "foo": {
          "arr": [
            1,
            2,
            3,
          ],
          "bar": {
            "baz": 3,
          },
          "blam": "5",
          "qux": 4,
        },
        "unmatched": [
          "--some-bool",
        ],
      }
    `);
    // Types should be inferred correctly
    parsed.foo?.bar?.baz?.toFixed();
    // It's an array of numbers
    parsed.foo?.arr?.reduce((acc, val) => acc + val, 0);
  });

  it('should support default values for object options', () => {
    expect(
      parser()
        .option('env', {
          type: 'object',
          properties: {
            foo: { type: 'string' },
          },
          default: { foo: 'default-foo' },
        })
        .parse([])
    ).toEqual({
      env: { foo: 'default-foo' },
      unmatched: [],
    });
  });

  it('should support required object options', () => {
    expect(() =>
      parser()
        .option('env', {
          type: 'object',
          properties: {
            foo: { type: 'string' },
          },
          required: true,
        })
        .parse([])
    ).toThrowAggregateErrorContaining('Missing required option env');
  });

  it('should support required properties within object options', () => {
    expect(() =>
      parser()
        .option('env', {
          type: 'object',
          properties: {
            foo: { type: 'string', required: true },
            bar: { type: 'string' },
          },
        })
        .parse(['--env.bar', 'test'])
    ).toThrowAggregateErrorContaining('Missing required option env.foo');
  });

  it('should support coerce for object options', () => {
    const result = parser()
      .option('env', {
        type: 'object',
        properties: {
          foo: { type: 'string', required: true },
          bar: { type: 'string', required: false },
        },
        default: {
          description: 'Default env object',
          value: { foo: 'default-foo', bar: 'default-bar', bax: 'default-bax' },
        },
        coerce: (val) => {
          return {
            ...val,
            baz: val.bar,
            foo: val.foo,
            coerced: true,
          };
        },
      })
      .parse(['--env.foo', 'test']);
    // The below lines test that types are inferred correctly
    // Foo is required, so it can't be undefined
    result.env?.foo.charAt(0);
    // Bar and baz are optional (baz is val.bar, bar is optional)
    result.env?.bar?.charAt(0);
    result.env?.baz?.charAt(0);
    //@ts-expect-error bax isn't on T, was only in default...
    result.env.bax;

    // The below tests that coercion was correctly applied
    expect(result.env).toEqual({ foo: 'test', coerced: true });
  });

  it('should support validate for object options', () => {
    expect(() =>
      parser()
        .option('env', {
          type: 'object',
          properties: {
            foo: { type: 'string' },
          },
          validate: (val) => val.foo === 'valid',
        })
        .parse(['--env.foo', 'invalid'])
    ).toThrowAggregateErrorContaining('Invalid value');
  });

  it('should support default values for nested properties within object options', () => {
    expect(
      parser()
        .option('env', {
          type: 'object',
          properties: {
            foo: { type: 'string', default: 'default-foo' },
            bar: { type: 'string', default: 'default-bar' },
          },
        })
        .parse(['--env.foo', 'custom'])
    ).toEqual({
      env: { foo: 'custom', bar: 'default-bar' },
      unmatched: [],
    });
  });

  it('should support required properties in deeply nested objects', () => {
    expect(() =>
      parser()
        .option('config', {
          type: 'object',
          properties: {
            server: {
              type: 'object',
              properties: {
                host: { type: 'string', required: true },
                port: { type: 'number' },
              },
            },
          },
        })
        .parse(['--config.server.port', '8080'])
    ).toThrowAggregateErrorContaining(
      'Missing required option config.server.host'
    );
  });

  it('should support default values in deeply nested objects', () => {
    expect(
      parser()
        .option('config', {
          type: 'object',
          properties: {
            server: {
              type: 'object',
              properties: {
                host: { type: 'string', default: 'localhost' },
                port: { type: 'number', default: 3000 },
              },
            },
          },
        })
        .parse(['--config.server.port', '8080'])
    ).toEqual({
      config: { server: { host: 'localhost', port: 8080 } },
      unmatched: [],
    });
  });

  it('should only require nested properties when parent object is present', () => {
    // When parent object is not present, nested required properties should not throw
    expect(
      parser()
        .option('config', {
          type: 'object',
          properties: {
            server: {
              type: 'object',
              properties: {
                host: { type: 'string', required: true },
                port: { type: 'number' },
              },
            },
            client: {
              type: 'object',
              properties: {
                endpoint: { type: 'string' },
              },
            },
          },
        })
        .parse(['--config.client.endpoint', 'https://example.com'])
    ).toEqual({
      config: { client: { endpoint: 'https://example.com' } },
      unmatched: [],
    });

    // When parent object IS present, nested required properties SHOULD throw
    expect(() =>
      parser()
        .option('config', {
          type: 'object',
          properties: {
            server: {
              type: 'object',
              properties: {
                host: { type: 'string', required: true },
                port: { type: 'number' },
              },
            },
            client: {
              type: 'object',
              properties: {
                endpoint: { type: 'string' },
              },
            },
          },
        })
        .parse(['--config.server.port', '8080'])
    ).toThrowAggregateErrorContaining(
      'Missing required option config.server.host'
    );
  });

  it('should support passing object options as JSON strings', () => {
    const result = parser()
      .option('config', {
        type: 'object',
        properties: {
          host: { type: 'string' },
          port: { type: 'number' },
        },
      })
      .parse(['--config', '{"host": "example.com", "port": 8080}']);

    expect(result).toEqual({
      config: { host: 'example.com', port: 8080 },
      unmatched: [],
    });
  });

  it('should merge JSON string with existing object values', () => {
    const result = parser()
      .option('config', {
        type: 'object',
        properties: {
          host: { type: 'string' },
          port: { type: 'number' },
          ssl: { type: 'boolean' },
        },
      })
      .parse([
        '--config.ssl',
        'true',
        '--config',
        '{"host": "example.com", "port": 8080}',
      ]);

    expect(result).toEqual({
      config: { host: 'example.com', port: 8080, ssl: true },
      unmatched: [],
    });
  });

  it('should validate JSON string format for object options', () => {
    expect(() =>
      parser()
        .option('config', {
          type: 'object',
          properties: {
            host: { type: 'string' },
          },
        })
        .parse(['--config', 'not-valid-json'])
    ).toThrow('Failed to parse config as JSON');
  });

  it('should reject non-object JSON values for object options', () => {
    expect(() =>
      parser()
        .option('config', {
          type: 'object',
          properties: {
            host: { type: 'string' },
          },
        })
        .parse(['--config', '["array", "not", "object"]'])
    ).toThrow('Expected config to be a JSON object');
  });

  it('should support mixed JSON and dot notation (JSON first, dot notation overrides)', () => {
    const result = parser()
      .option('config', {
        type: 'object',
        properties: {
          server: {
            type: 'object',
            properties: {
              host: { type: 'string' },
              port: { type: 'number' },
            },
          },
        },
      })
      .parse([
        '--config',
        '{"server": {"host": "json.example.com", "port": 3000}}',
        '--config.server.port',
        '9000',
      ]);

    expect(result).toEqual({
      config: { server: { host: 'json.example.com', port: 9000 } },
      unmatched: [],
    });
  });

  it('should apply nested defaults before coerce for object options', () => {
    const coerceCalls: any[] = [];
    const result = parser()
      .option('config', {
        type: 'object',
        properties: {
          server: {
            type: 'object',
            properties: {
              host: { type: 'string', default: 'localhost' },
              port: { type: 'number', default: 3000 },
            },
          },
        },
        coerce: (val) => {
          // Track what the value looks like when coerce is called
          coerceCalls.push(JSON.parse(JSON.stringify(val)));
          return { ...val, coerced: true };
        },
      })
      .parse(['--config.server.port', '8080']);

    // Coerce should have been called with defaults already applied
    expect(coerceCalls[0]).toEqual({
      server: { host: 'localhost', port: 8080 },
    });

    // Final result should have coerce applied
    expect(result).toEqual({
      config: { server: { host: 'localhost', port: 8080 }, coerced: true },
      unmatched: [],
    });
  });

  it('should only apply nested defaults when parent object has at least one property set', () => {
    const result = parser()
      .option('config', {
        type: 'object',
        properties: {
          server: {
            type: 'object',
            properties: {
              host: { type: 'string', default: 'localhost' },
              port: { type: 'number', default: 3000 },
            },
          },
          database: {
            type: 'object',
            properties: {
              host: { type: 'string', default: 'db.local' },
              port: { type: 'number', default: 5432 },
            },
          },
        },
      })
      .parse(['--config.server.port', '8080']);

    // Server defaults should be applied since server.port was set
    // Database defaults should NOT be applied since no database property was set
    expect(result).toEqual({
      config: {
        server: { host: 'localhost', port: 8080 },
      },
      unmatched: [],
    });
  });

  it('should not apply top-level object default if no properties are explicitly set', () => {
    const result = parser()
      .option('config', {
        type: 'object',
        properties: {
          server: {
            type: 'object',
            properties: {
              host: { type: 'string', default: 'localhost' },
              port: { type: 'number', default: 3000 },
            },
          },
        },
        default: {
          server: { host: 'default-host', port: 9999 },
        },
      })
      .option('other', { type: 'string' })
      .parse(['--other', 'value']);

    // Top-level default should apply only if config is not set at all
    expect(result).toEqual({
      config: { server: { host: 'default-host', port: 9999 } },
      other: 'value',
      unmatched: [],
    });
  });

  it('should read values from config files', () => {
    const configurationLoader = makeMockConfigLoader({
      [join(process.cwd(), '.myclirc')]: {
        extends: './node_modules/.myclirc',
        foo: 'hello',
        bar: 42,
      },
      [join(process.cwd(), 'node_modules', '.myclirc')]: {
        baz: true,
        foo: 'world',
        extra: 'not used',
      },
    });
    expect(
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .option('baz', { type: 'boolean' })
        .config(configurationLoader)
        .parse([])
    ).toEqual({ foo: 'hello', bar: 42, baz: true, unmatched: [] });
  });

  it('should follow precedence of provided flag < env var < config file', async () => {
    await withEnv(
      {
        FOO: 'env',
        BAR: 'env',
      },
      () => {
        const configLoader = makeMockConfigLoader({
          [join(process.cwd(), '.myclirc')]: {
            foo: 'configured',
            bar: 'configured',
            baz: 'configured',
          },
        });
        expect(
          parser()
            .option('foo', { type: 'string' })
            .option('bar', { type: 'string' })
            .option('baz', { type: 'string' })
            .config(configLoader)
            .env()
            .parse(['--foo', 'override'])
        ).toEqual({
          foo: 'override',
          bar: 'env',
          baz: 'configured',
          unmatched: [],
        });
      }
    );
  });

  it('should not return unrelated values from config files', () => {
    const configurationLoader = makeMockConfigLoader({
      [join(process.cwd(), '.myclirc')]: {
        foo: 'hello',
        bar: 42,
        extra: 'not used',
      },
    });
    expect(
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .config(configurationLoader)
        .parse([])
    ).toEqual({ foo: 'hello', bar: 42, unmatched: [] });
  });

  it('should not read config files multiple times for more than one option', () => {
    let configRead = 0;
    const configurationLoader: ConfigurationProvider<any> = {
      resolve: () => 'some-file',
      load: () => {
        configRead++;
        return {
          foo: 'hello',
          bar: 42,
          baz: true,
        };
      },
    };
    expect(
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .option('baz', { type: 'boolean' })
        .config(configurationLoader)
        .parse([])
    ).toEqual({ foo: 'hello', bar: 42, baz: true, unmatched: [] });
    expect(configRead).toBe(1);
  });

  it('should support AggregateConfigProvider', () => {
    const providerA: ConfigurationProvider<any> = {
      resolve: (dir) => join(dir, '.configA'),
      load: () => ({ foo: 'fromA' }),
    };
    const providerB: ConfigurationProvider<any> = {
      resolve: (dir) => join(dir, '.configB'),
      load: () => ({ bar: 2 }),
    };
    const aggregate = new AggregateConfigProvider([providerA, providerB]);

    expect(
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .config(aggregate)
        .parse([])
    ).toEqual({ foo: 'fromA', bar: 2, unmatched: [] });
  });

  it('should support registering multiple providers as an array', () => {
    const providerA: ConfigurationProvider<any> = {
      resolve: (dir) => join(dir, '.configA'),
      load: () => ({ foo: 'fromA' }),
    };
    const providerB: ConfigurationProvider<any> = {
      resolve: (dir) => join(dir, '.configB'),
      load: () => ({ bar: 2 }),
    };

    expect(
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .config([providerA, providerB])
        .parse([])
    ).toEqual({ foo: 'fromA', bar: 2, unmatched: [] });
  });

  it('should support constructors that register multiple providers', () => {
    class LoaderPair {
      constructor(options: { foo: string; bar: number }) {
        return [
          {
            resolve: () => 'a',
            load: () => ({ foo: options.foo }),
          },
          {
            resolve: () => 'b',
            load: () => ({ bar: options.bar }),
          },
        ] as ConfigurationProvider<any>[];
      }
    }

    expect(
      parser()
        .option('foo', { type: 'string' })
        .option('bar', { type: 'number' })
        .config(LoaderPair, { foo: 'hello', bar: 42 })
        .parse([])
    ).toEqual({ foo: 'hello', bar: 42, unmatched: [] });
  });

  it('should accept a pre-built provider with `default` metadata via the (provider, options) overload', async () => {
    const writes: Array<{ next: any; targetPath?: string | URL }> = [];
    const provider: ConfigurationProvider<any> = {
      // Never resolves from cwd — forces the default fallback path.
      resolve: () => undefined,
      load: () => ({}),
      updateConfig: async (updater, options) => {
        const next =
          typeof updater === 'function' ? await (updater as any)({}) : updater;
        writes.push({ next, targetPath: options?.targetPath });
      },
    };

    const p = parser()
      .option('foo', { type: 'string' })
      .config(provider, { default: '/new/home/config.json' });

    // Still parses successfully (no provider resolved, no values).
    expect(p.parse([])).toEqual({ unmatched: [] });

    // updateConfig falls through to the default path attached via the
    // new overload.
    await p.updateConfig({ foo: 'hello' });

    expect(writes).toHaveLength(1);
    expect(writes[0].next).toEqual({ foo: 'hello' });
    expect(writes[0].targetPath).toBe('/new/home/config.json');
  });
});

describe('normalize: false', () => {
  const base = () =>
    parser({ validate: false, normalize: false })
      .option('name', { type: 'string', default: 'def' })
      .option('tags', { type: 'array', items: 'string', default: ['d'] });

  it('leaves out defaults the tokens do not set', () => {
    expect(base().parse(['--tags', 'a'])).toEqual({
      tags: ['a'],
      unmatched: [],
    });
  });

  it('continues an earlier parse when its result is passed back in', () => {
    const first = base().parse(['--tags', 'a']);
    const second = base()
      .clone({ ...base().options, normalize: true })
      .parse(['--tags', 'b'], first);
    expect(second).toEqual({
      name: 'def',
      tags: ['a', 'b'],
      unmatched: [],
    });
  });
});

describe('pick and omit', () => {
  const base = () =>
    parser()
      .option('verbose', { type: 'boolean' })
      .option('logFile', { type: 'string' })
      .option('dryRun', { type: 'boolean' })
      .positional('target', { type: 'string' });

  it('pick keeps only the listed options', () => {
    const picked = base().pick(['verbose', 'target']);
    expect(Object.keys(picked.configuredOptions)).toEqual([
      'verbose',
      'target',
    ]);
    expect(picked.configuredPositionals.map((p) => p.key)).toEqual(['target']);
    expect(picked.parse(['app', '--verbose', '--logFile', 'a.log'])).toEqual({
      target: 'app',
      verbose: true,
      unmatched: ['--logFile', 'a.log'],
    });
  });

  it('omit drops the listed options', () => {
    const omitted = base().omit(['logFile', 'target']);
    expect(Object.keys(omitted.configuredOptions)).toEqual([
      'verbose',
      'dryRun',
    ]);
    expect(omitted.configuredPositionals).toEqual([]);
  });

  it('returns a new parser and leaves the original untouched', () => {
    const original = base();
    const picked = original.pick(['verbose']);
    picked.option('port', { type: 'number' });
    expect(Object.keys(original.configuredOptions)).toEqual([
      'verbose',
      'logFile',
      'dryRun',
      'target',
    ]);
  });

  it('drops conflicts and implications that name a removed option', () => {
    const p = base()
      .conflicts('verbose', 'logFile')
      .conflicts('verbose', 'dryRun')
      .implies('dryRun', 'logFile')
      .omit(['logFile']);
    expect(p.configuredConflicts).toEqual({
      verbose: new Set(['dryRun']),
      dryRun: new Set(['verbose']),
    });
    expect(p.configuredImplies).toEqual({});
    expect(p.parse(['--dryRun'])).toEqual({ dryRun: true, unmatched: [] });
  });
});

describe('parser.updateConfig', () => {
  function makeUpdatableProvider() {
    const writes: any[] = [];
    let current: Record<string, any> = {};
    const provider: ConfigurationProvider<any> = {
      resolve: () => '/root/.config.json',
      load: () => current,
      updateConfig: async (updater, options) => {
        const next =
          typeof updater === 'function'
            ? await (updater as any)(current)
            : updater;
        writes.push({ next, targetPath: options?.targetPath });
        current = next;
      },
    };
    return { provider, writes, getCurrent: () => current };
  }

  it('should route partial updates to the owning provider before parse runs', async () => {
    const { provider, writes } = makeUpdatableProvider();
    const p = parser()
      .option('foo', { type: 'string' })
      .option('bar', { type: 'number' })
      .config(provider);

    await p.updateConfig({ foo: 'hello', bar: 7 });

    expect(writes).toHaveLength(1);
    expect(writes[0].next).toEqual({ foo: 'hello', bar: 7 });
  });

  it('should reflect updated values when parsing after updateConfig', async () => {
    const { provider } = makeUpdatableProvider();
    const p = parser()
      .option('foo', { type: 'string' })
      .option('bar', { type: 'number' })
      .config(provider);

    await p.updateConfig({ foo: 'hello', bar: 7 });

    expect(p.parse([])).toEqual({ foo: 'hello', bar: 7, unmatched: [] });
  });

  it('should fall through to the default target path when no provider resolves', async () => {
    const writes: any[] = [];
    const provider: ConfigurationProvider<any> = {
      resolve: () => undefined,
      load: () => ({}),
      updateConfig: async (updater, options) => {
        const next =
          typeof updater === 'function' ? await (updater as any)({}) : updater;
        writes.push({ next, targetPath: options?.targetPath });
      },
    };

    class JsonLoader {
      constructor(_opts: { filename: string }) {
        return provider;
      }
    }

    const p = parser()
      .option('theme', { type: 'string' })
      .option('lang', { type: 'string' })
      .config(JsonLoader as any, {
        filename: 'my-tool.config.json',
        default: '/new/home/my-tool.config.json',
      });

    await p.updateConfig({ theme: 'dark', lang: 'fr' });

    expect(writes).toHaveLength(1);
    expect(writes[0].next).toEqual({ theme: 'dark', lang: 'fr' });
    expect(writes[0].targetPath).toBe('/new/home/my-tool.config.json');
  });

  it('should support lazy default functions returning a target path', async () => {
    const writes: any[] = [];
    const provider: ConfigurationProvider<any> = {
      resolve: () => undefined,
      load: () => ({}),
      updateConfig: async (_updater, options) => {
        writes.push(options?.targetPath);
      },
    };

    class JsonLoader {
      constructor(_opts: { filename: string }) {
        return provider;
      }
    }

    let callCount = 0;
    const p = parser()
      .option('key', { type: 'string' })
      .config(JsonLoader as any, {
        filename: 'my.json',
        default: () => {
          callCount++;
          return '/fresh/my.json';
        },
      });

    await p.updateConfig({ key: 'value' });

    expect(callCount).toBe(1);
    expect(writes).toEqual(['/fresh/my.json']);
  });

  it('should throw a descriptive error when no provider resolves and no default is configured', async () => {
    const provider: ConfigurationProvider<any> = {
      resolve: () => undefined,
      load: () => ({}),
      updateConfig: async () => {},
    };

    const p = parser().option('foo', { type: 'string' }).config(provider);

    await expect(p.updateConfig({ foo: 'bar' })).rejects.toThrow(
      /no provider resolved/
    );
  });

  it('should route each key to its owning provider across multiple providers', async () => {
    const writesA: any[] = [];
    const writesB: any[] = [];
    const providerA: ConfigurationProvider<any> = {
      resolve: () => '/root/.a',
      load: () => ({ alpha: 'a-value' }),
      updateConfig: async (updater) => {
        const next =
          typeof updater === 'function'
            ? await (updater as any)({ alpha: 'a-value' })
            : updater;
        writesA.push(next);
      },
    };
    const providerB: ConfigurationProvider<any> = {
      resolve: () => '/root/.b',
      load: () => ({ beta: 'b-value' }),
      updateConfig: async (updater) => {
        const next =
          typeof updater === 'function'
            ? await (updater as any)({ beta: 'b-value' })
            : updater;
        writesB.push(next);
      },
    };

    const p = parser()
      .option('alpha', { type: 'string' })
      .option('beta', { type: 'string' })
      .config([providerA, providerB]);

    await p.updateConfig({ alpha: 'A2', beta: 'B2' });

    expect(writesA).toEqual([{ alpha: 'A2' }]);
    expect(writesB).toEqual([{ beta: 'B2' }]);
  });

  it('should support updater function via proxy tracking', async () => {
    const writes: any[] = [];
    let current: Record<string, any> = { alpha: 'orig', count: 5 };
    const provider: ConfigurationProvider<any> = {
      resolve: () => '/root/.config',
      load: () => current,
      updateConfig: async (updater) => {
        const next =
          typeof updater === 'function'
            ? await (updater as any)(current)
            : updater;
        writes.push(next);
        current = next;
      },
    };

    const p = parser()
      .option('alpha', { type: 'string' })
      .option('count', { type: 'number' })
      .config(provider);

    await p.updateConfig((config) => {
      config.count = (config as any).count + 1;
    });

    expect(writes).toHaveLength(1);
    // Only `count` was set, `alpha` should be untouched from the original
    expect(writes[0]).toEqual({ alpha: 'orig', count: 6 });
  });
});

describe('oneOf options', () => {
  it('should parse string value for oneOf [string, boolean]', () => {
    const result = parser()
      .option('color', {
        type: 'oneOf',
        valueTypes: [{ type: 'string' }, { type: 'boolean' }],
      })
      .parse(['--color', 'always']);
    expect(result.color).toBe('always');
  });

  it('should parse bare flag as true for oneOf with boolean', () => {
    const result = parser()
      .option('color', {
        type: 'oneOf',
        valueTypes: [{ type: 'string' }, { type: 'boolean' }],
      })
      .parse(['--color']);
    expect(result.color).toBe(true);
  });

  it('should parse --no-flag as false for oneOf with boolean', () => {
    const result = parser()
      .option('color', {
        type: 'oneOf',
        valueTypes: [{ type: 'string' }, { type: 'boolean' }],
      })
      .parse(['--no-color']);
    expect(result.color).toBe(false);
  });

  it('should parse true/false literals as boolean when boolean is in valueTypes', () => {
    const p = parser().option('color', {
      type: 'oneOf',
      valueTypes: [{ type: 'string' }, { type: 'boolean' }],
    });
    expect(p.parse(['--color', 'true']).color).toBe(true);
    expect(p.parse(['--color', 'false']).color).toBe(false);
  });

  it('should error on bare flag when boolean is not in valueTypes', () => {
    expect(() =>
      parser()
        .option('port', {
          type: 'oneOf',
          valueTypes: [{ type: 'number' }, { type: 'string' }],
        })
        .parse(['--port'])
    ).toThrow();
  });

  it('should error on --no-flag when boolean is not in valueTypes', () => {
    expect(() =>
      parser()
        .option('port', {
          type: 'oneOf',
          valueTypes: [{ type: 'number' }, { type: 'string' }],
        })
        .parse(['--no-port'])
    ).toThrow();
  });

  it('should try non-boolean parsers in array order', () => {
    const result = parser()
      .option('val', {
        type: 'oneOf',
        valueTypes: [{ type: 'number' }, { type: 'string' }],
      })
      .parse(['--val', '42']);
    expect(result.val).toBe(42);
  });

  it('should fall through to string when number fails', () => {
    const result = parser()
      .option('val', {
        type: 'oneOf',
        valueTypes: [{ type: 'number' }, { type: 'string' }],
      })
      .parse(['--val', 'hello']);
    expect(result.val).toBe('hello');
  });

  it('should apply per-value-type choices', () => {
    expect(() =>
      parser()
        .option('color', {
          type: 'oneOf',
          valueTypes: [
            { type: 'string', choices: ['auto', 'always', 'never'] },
            { type: 'boolean' },
          ],
        })
        .parse(['--color', 'invalid'])
    ).toThrow(/Invalid value/);
  });

  it('should apply per-value-type coerce on matched type', () => {
    const result = parser()
      .option('val', {
        type: 'oneOf',
        valueTypes: [
          { type: 'string', coerce: (v: string) => v.toUpperCase() },
          { type: 'boolean' },
        ],
      })
      .parse(['--val', 'hello']);
    expect(result.val).toBe('HELLO');
  });

  it('should fall through when per-value-type validate rejects', () => {
    const result = parser()
      .option('val', {
        type: 'oneOf',
        valueTypes: [
          { type: 'number', validate: (v: number) => v > 100 },
          { type: 'string' },
        ],
      })
      .parse(['--val', '42']);
    // 42 parses as number but validate rejects (42 > 100 is false),
    // so falls through to string parser
    expect(result.val).toBe('42');
  });

  it('should use default value', () => {
    const result = parser()
      .option('color', {
        type: 'oneOf',
        valueTypes: [{ type: 'string' }, { type: 'boolean' }],
        default: 'auto',
      })
      .parse([]);
    expect(result.color).toBe('auto');
  });

  it('should work with = syntax', () => {
    const result = parser()
      .option('color', {
        type: 'oneOf',
        valueTypes: [{ type: 'string' }, { type: 'boolean' }],
      })
      .parse(['--color=always']);
    expect(result.color).toBe('always');
  });
});

export async function withEnv(
  env: NodeJS.ProcessEnv,
  cb: () => void | Promise<void>
) {
  const original = process.env;
  process.env = { ...original, ...env };
  try {
    await cb();
  } finally {
    process.env = original;
  }
}

describe('config `default` locations', () => {
  const originalFs = getFileSystemProvider();
  const originalEnv = getEnvironmentProvider();
  let fs: MemoryFileSystemProvider;

  beforeEach(() => {
    fs = new MemoryFileSystemProvider();
    setFileSystemProvider(fs);
    setEnvironmentProvider(new MemoryEnvironmentProvider({ cwd: '/work' }));
  });

  afterEach(() => {
    setFileSystemProvider(originalFs);
    setEnvironmentProvider(originalEnv);
  });

  const userTool = (defaultPath: DefaultConfig = '/home/.config/tool.json') =>
    parser()
      .option('theme', { type: 'string', default: 'light' })
      .option('count', { type: 'number' })
      .config(JsonFileConfigLoader, {
        filename: 'tool.json',
        default: defaultPath,
      });

  const readJson = (path: string) => JSON.parse(fs.files[path]);

  it('reads a written default file back on a later parse', async () => {
    await userTool().updateConfig({ theme: 'dark' });
    expect(readJson('/home/.config/tool.json')).toEqual({ theme: 'dark' });

    expect(userTool().parse([]).theme).toBe('dark');
  });

  it('merges a default file under a resolving provider key by key', () => {
    fs.files['/work/project.json'] = JSON.stringify({ theme: 'project' });
    fs.files['/home/.config/tool.json'] = JSON.stringify({
      theme: 'user',
      count: 3,
    });

    const args = parser()
      .option('theme', { type: 'string' })
      .option('count', { type: 'number' })
      .config(JsonFileConfigLoader, { filename: 'project.json' })
      .config(JsonFileConfigLoader, {
        filename: 'tool.json',
        default: '/home/.config/tool.json',
      })
      .parse([]);

    expect(args.theme).toBe('project');
    expect(args.count).toBe(3);
  });

  it('writes updater changes back to the default file they were read from', async () => {
    fs.files['/home/.config/tool.json'] = JSON.stringify({ count: 5 });

    await userTool().updateConfig((config) => {
      config.count = (config.count ?? 0) + 1;
    });

    expect(readJson('/home/.config/tool.json')).toEqual({ count: 6 });
  });

  it('reads and writes the cwd file when it resolves, even if empty', async () => {
    fs.files['/work/tool.json'] = '{}';
    fs.files['/home/.config/tool.json'] = JSON.stringify({ count: 5 });

    await userTool().updateConfig((config) => {
      config.count = (config.count ?? 0) + 1;
    });

    expect(readJson('/work/tool.json')).toEqual({ count: 1 });
    expect(readJson('/home/.config/tool.json')).toEqual({ count: 5 });
  });

  it('requires async defaults to be resolved before parsing', async () => {
    fs.files['/home/.config/tool.json'] = JSON.stringify({ theme: 'dark' });
    const p = userTool(async () => '/home/.config/tool.json');

    expect(() => p.parse([])).toThrow(/resolveConfigDefaults/);

    await p.resolveConfigDefaults();
    expect(p.parse([]).theme).toBe('dark');
  });

  it('retries an async default after it rejects', async () => {
    fs.files['/home/.config/tool.json'] = JSON.stringify({ theme: 'dark' });
    let calls = 0;
    const p = userTool(async () => {
      calls++;
      if (calls === 1) throw new Error('HOME unset');
      return '/home/.config/tool.json';
    });

    await expect(p.resolveConfigDefaults()).rejects.toThrow('HOME unset');
    await p.resolveConfigDefaults();

    expect(p.parse([]).theme).toBe('dark');
    expect(calls).toBe(2);
  });

  it('reads a default file for a read-only provider', () => {
    fs.files['/home/.config/tool.json'] = JSON.stringify({ theme: 'dark' });
    const readOnly: ConfigurationProvider<any> = {
      resolve: () => undefined,
      load: (file) => JSON.parse(fs.readFileSync(file as string)),
    };

    const args = parser()
      .option('theme', { type: 'string' })
      .config(readOnly, { default: '/home/.config/tool.json' })
      .parse([]);

    expect(args.theme).toBe('dark');
  });

  describe('with several filenames', () => {
    const multiTool = () =>
      parser()
        .option('theme', { type: 'string' })
        .config(JsonFileConfigLoader, {
          filename: ['first.json', 'second.json'],
          default: '/home/.config/tool.json',
        });

    it('ignores the default when a later filename resolves', () => {
      fs.files['/work/second.json'] = JSON.stringify({ theme: 'project' });
      fs.files['/home/.config/tool.json'] = JSON.stringify({ theme: 'user' });

      expect(multiTool().parse([]).theme).toBe('project');
    });

    it('writes to the resolving filename, not the default', async () => {
      fs.files['/work/second.json'] = JSON.stringify({ theme: 'project' });
      fs.files['/home/.config/tool.json'] = JSON.stringify({ theme: 'user' });

      await multiTool().updateConfig({ theme: 'dark' });

      expect(readJson('/work/second.json')).toEqual({ theme: 'dark' });
      expect(readJson('/home/.config/tool.json')).toEqual({ theme: 'user' });
    });

    it('reads the default when no filename resolves', () => {
      fs.files['/home/.config/tool.json'] = JSON.stringify({ theme: 'user' });

      expect(multiTool().parse([]).theme).toBe('user');
    });

    it('creates the default file when no filename resolves', async () => {
      await multiTool().updateConfig({ theme: 'dark' });

      expect(readJson('/home/.config/tool.json')).toEqual({ theme: 'dark' });
    });

    describe('next to another provider, with the default unused', () => {
      const withSibling = () =>
        parser()
          .option('theme', { type: 'string' })
          .option('count', { type: 'number' })
          .config(JsonFileConfigLoader, {
            filename: ['a.json', 'b.json'],
            default: '/home/.config/tool.json',
          })
          .config(JsonFileConfigLoader, { filename: 'c.json' });

      it('follows extends through every registered provider', () => {
        fs.files['/work/a.json'] = JSON.stringify({ extends: '/base' });
        fs.files['/base/c.json'] = JSON.stringify({ count: 7 });

        expect(withSibling().parse([]).count).toBe(7);
      });

      it('lets an explicit value beat an inherited one', () => {
        fs.files['/work/a.json'] = JSON.stringify({ extends: '/base' });
        fs.files['/base/a.json'] = JSON.stringify({ theme: 'base' });
        fs.files['/work/c.json'] = JSON.stringify({ theme: 'explicit' });

        expect(withSibling().parse([]).theme).toBe('explicit');
      });
    });
  });

  it('writes against the current directory on every update', async () => {
    fs.files['/a/first.json'] = JSON.stringify({ theme: 'a' });
    fs.files['/b/second.json'] = JSON.stringify({ theme: 'b' });
    const p = parser()
      .option('theme', { type: 'string' })
      .config(JsonFileConfigLoader, { filename: 'first.json' })
      .config(JsonFileConfigLoader, { filename: 'second.json' });

    setEnvironmentProvider(new MemoryEnvironmentProvider({ cwd: '/a' }));
    await p.updateConfig({ theme: 'from-a' });
    setEnvironmentProvider(new MemoryEnvironmentProvider({ cwd: '/b' }));
    await p.updateConfig({ theme: 'from-b' });

    expect(readJson('/a/first.json')).toEqual({ theme: 'from-a' });
    expect(readJson('/b/second.json')).toEqual({ theme: 'from-b' });
  });

  describe('inside a registered aggregate', () => {
    const nestedTool = (defaultPath: DefaultConfig) =>
      parser()
        .option('theme', { type: 'string' })
        .config(
          new AggregateConfigProvider<any>([
            {
              provider: new JsonFileConfigLoader({ filename: 'tool.json' }),
              default: defaultPath,
            },
          ])
        );

    it('reads the nested default file', () => {
      fs.files['/home/.config/tool.json'] = JSON.stringify({ theme: 'dark' });

      expect(nestedTool('/home/.config/tool.json').parse([]).theme).toBe(
        'dark'
      );
    });

    it('creates the nested default file on a fresh write', async () => {
      await nestedTool('/home/.config/tool.json').updateConfig({
        theme: 'dark',
      });

      expect(readJson('/home/.config/tool.json')).toEqual({ theme: 'dark' });
    });

    it('writes keys read from the nested default file back to it', async () => {
      fs.files['/home/.config/tool.json'] = JSON.stringify({ theme: 'dark' });

      await nestedTool('/home/.config/tool.json').updateConfig((config) => {
        config.theme = 'light';
      });

      expect(readJson('/home/.config/tool.json')).toEqual({ theme: 'light' });
    });

    it('resolves a nested async default', async () => {
      fs.files['/home/.config/tool.json'] = JSON.stringify({ theme: 'dark' });
      const p = nestedTool(async () => '/home/.config/tool.json');

      await p.resolveConfigDefaults();

      expect(p.parse([]).theme).toBe('dark');
    });

    it('does not read a default while following extends', () => {
      fs.files['/work/tool.json'] = JSON.stringify({
        extends: '/elsewhere',
        lang: 'en',
      });
      fs.files['/home/.config/tool.json'] = JSON.stringify({ theme: 'dark' });

      const args = nestedTool('/home/.config/tool.json')
        .option('lang', { type: 'string' })
        .parse([]);

      expect(args.lang).toBe('en');
      expect(args.theme).toBeUndefined();
    });
  });
});

describe('config `default` location types', () => {
  const pathOnly: ConfigurationProvider<any, string> = {
    resolve: () => undefined,
    load: (path) => ({ theme: path.slice(1) }),
  };
  const urlOnly: ConfigurationProvider<any, URL> = {
    resolve: () => undefined,
    load: (url) => ({ theme: url.pathname }),
  };

  it('accepts a default that matches the provider location', () => {
    parser()
      .config(pathOnly, { default: '/home/tool.json' })
      .config(urlOnly, { default: new URL('file:///home/tool.json') });
  });

  it('rejects a mismatched default', () => {
    parser()
      // @ts-expect-error The provider only loads string paths.
      .config(pathOnly, { default: new URL('file:///home/tool.json') })
      // @ts-expect-error The provider only loads URLs.
      .config(urlOnly, { default: '/home/tool.json' });
  });
});
