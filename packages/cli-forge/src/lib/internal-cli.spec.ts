import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigurationFiles,
  MemoryEnvironmentProvider,
  MemoryFileSystemProvider,
  ValidationFailedError,
  getEnvironmentProvider,
  getFileSystemProvider,
  setEnvironmentProvider,
  setFileSystemProvider,
} from '@cli-forge/parser';
import { InternalCLI } from './internal-cli';
import { cli, HandlerExecutionError } from './public-api';
import type { CLI } from './public-api';
import { getCommandContext } from './context';
import { ConfigurationProviders } from './configuration-providers';
import type { PromptProvider } from './prompt-types';

const ORIGINAL_CONSOLE_LOG = console.log;

function mockConsoleLog() {
  const lines: string[] = [];
  console.log = (...contents) =>
    lines.push(
      contents
        .map((s) => (typeof s === 'string' ? s : JSON.stringify(s)))
        .join(' ')
    );
  return {
    getOutput: () => lines.join('\n'),
    restore: () => {
      console.log = ORIGINAL_CONSOLE_LOG;
    },
  };
}

describe('cliForge', () => {
  afterEach(() => {
    // Tests that contain handlers which fail
    // set process.exitCode to 1
    process.exitCode = undefined;

    // Restore console.log
    console.log = ORIGINAL_CONSOLE_LOG;
  });

  it('typings should work', async () => {
    await cli('test cli')
      .option('foo', { type: 'string', required: true })
      .command('bar', {
        builder: (argv) => argv.option('baz', { type: 'number' }),
        handler: (args) => {
          // baz should be a number
          args.baz?.toFixed();

          // foo should be a string
          args.foo.concat('bar');
        },
      })
      .forge(['--foo', 'hello', 'bar', '--baz', '42']);
  });

  it('should run commands', async () => {
    let ran = false;
    let bar;
    await cli('test')
      .command('foo', {
        builder: (argv) => argv.option('bar', { type: 'string' }),
        handler: (args) => {
          ran = true;
          bar = args.bar;
        },
      })
      .forge(['foo', '--bar', 'baz']);
    expect(ran).toBe(true);
    expect(bar).toBe('baz');
  });

  it('should run commands by alias', async () => {
    const ran: Record<string, number> = {};
    const makeHandler = (name: string) => () => {
      ran[name] = (ran[name] || 0) + 1;
    };

    const test = cli('test')
      .command('foo', {
        alias: ['f'],
        builder: (argv) => argv,
        handler: makeHandler('foo'),
      })
      .command('bar', {
        alias: ['$0'],
        builder: (argv) => argv,
        handler: makeHandler('bar'),
      }) as Partial<InternalCLI>;
    await test.clone?.().forge(['f']);
    await test.clone?.().forge(['foo']);
    await test.clone?.().forge(['bar']);
    await test.clone?.().forge([]);
    expect(ran).toMatchInlineSnapshot(`
      {
        "bar": 2,
        "foo": 2,
      }
    `);
  });

  it('should parse positional args when command is invoked via $0 alias', async () => {
    // When a parent CLI has options and a subcommand uses alias: ['$0'],
    // invoking without the subcommand name should still parse positionals
    // defined by the subcommand's builder.
    let receivedArgs: any;
    await cli('test', {
      builder: (args) =>
        args.option('url', { type: 'string' }).command('search', {
          alias: ['$0'],
          builder: (c) =>
            c.positional('query', { type: 'string', required: true }),
          handler: (handlerArgs) => {
            receivedArgs = handlerArgs;
          },
        }),
    }).forge(['hello']);
    expect(receivedArgs.query).toBe('hello');
    expect(receivedArgs.unmatched).toEqual([]);
  });

  it('should not run subcommand builder twice when aliased to $0', async () => {
    let builderCallCount = 0;
    await cli('test')
      .command('search', {
        alias: ['$0'],
        builder: (c) => {
          builderCallCount++;
          return c.positional('query', { type: 'string', required: true });
        },
        handler: () => {
          // noop
        },
      })
      .forge(['search', 'hello']);
    expect(builderCallCount).toBe(1);
  });

  it('should not run subcommand builder thats aliased to $0 when executing other command', async () => {
    await cli('test')
      .command('search', {
        alias: ['$0'],
        builder: () => {
          throw new Error('should not run builder');
        },
        handler: () => {
          throw new Error('should not run handler');
        },
      })
      .command('other', {
        builder: (c) => c,
        handler: () => {
          /* noop */
        },
      })
      .forge(['other']);
    // Would have thrown  if the search command's builder had been run,
    // but typed as Promise<T> | T, this one is static, so .resolves fails because
    // its not a promise, but we can still assert that it ran without error by reaching this line.
    expect(true).toBe(true);
  });

  it('should run parent command if no subcommand is given', () => {
    const ran = { foo: false, bar: false };
    cli('test')
      .command('$0', {
        builder: (argv) => argv.option('bar', { type: 'string' }),
        handler: () => {
          ran.foo = true;
        },
      })
      .command('bar', {
        builder: (argv) => argv.option('baz', { type: 'string' }),
        handler: () => {
          ran.bar = true;
        },
      })
      .forge(['something']);
    expect(ran.foo).toBe(true);
  });

  it('should be able to run subcommands', () => {
    const ran = { format: false, formatCheck: false };
    cli('test')
      .option('baz', { type: 'string' })
      .command('format', {
        builder: (argv) =>
          argv.option('bar', { type: 'string' }).command('check', {
            builder: (argv) => argv.option('foo', { type: 'string' }),
            handler: (argv) => {
              // Checks that all parent command options are available on
              // subcommands.
              argv.bar;
              argv.foo;
              argv.baz;
              ran.formatCheck = true;
            },
          }),
        handler: () => {
          ran.format = true;
        },
      })
      .forge(['format', 'check']);
    expect(ran).toMatchInlineSnapshot(`
      {
        "format": false,
        "formatCheck": true,
      }
    `);
  });

  it('should generate help text', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .option('baz', { type: 'string', choices: ['a', 'b'] })
      .option('qux', {
        type: 'string',
        required: true,
      })
      .option('quux', {
        type: 'string',
        default: 'a',
      })
      .command('format', {
        builder: (argv) =>
          argv.option('bar', { type: 'string' }).command('check', {
            builder: (argv) => argv.option('foo', { type: 'string' }),
            handler: () => {
              // No side effect needed.
            },
          }),
        handler: () => {
          // Not invoked.
        },
      })
      .forge(['--help']);
    expect(getOutput()).toMatchInlineSnapshot(`
      "Usage: test

      Commands:
        format

      Options:
        --help, -h - Show help for the current command  
        --version  - Show the version number for the CLI
        --baz      - (a, b)                             
        --qux      - [required]                         
        --quux     - [default: a]                       
       
      Run \`test [command] --help\` for more information on a command"
    `);
  });

  it('should not show hidden subcommands in help', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .command('visible', {
        handler: () => {
          // Not invoked.
        },
      })
      .command('secret', {
        hidden: true,
        handler: () => {
          // Not invoked.
        },
      })
      .forge(['--help']);

    const output = getOutput();
    expect(output).toContain('Commands:\n  visible');
    expect(output).not.toContain('secret');
  });

  it('should omit command help section when all subcommands are hidden', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .command('secret', {
        hidden: true,
        handler: () => {
          // Not invoked.
        },
      })
      .forge(['--help']);

    const output = getOutput();
    expect(output).not.toContain('\nCommands:\n');
    expect(output).not.toContain('[command] --help');
  });

  it('should support fluent .hidden() when composing a sub-CLI before registering it', async () => {
    const { getOutput } = mockConsoleLog();
    const secretCommand = cli('secret')
      .hidden()
      .command('$0', {
        handler: () => {
          // Not invoked.
        },
      });
    await cli('test')
      .command('visible', {
        handler: () => {
          // Not invoked.
        },
      })
      .command(secretCommand as any)
      .forge(['--help']);

    const output = getOutput();
    expect(output).toContain('Commands:\n  visible');
    expect(output).not.toContain('secret');
  });

  it('should allow .hidden(false) to unhide a previously hidden command', async () => {
    const { getOutput } = mockConsoleLog();
    const exposed = cli('exposed')
      .hidden()
      .hidden(false)
      .command('$0', {
        handler: () => {
          // Not invoked.
        },
      });
    await cli('test').command(exposed as any).forge(['--help']);

    expect(getOutput()).toContain('Commands:\n  exposed');
  });

  it('should generate help text for subcommands', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .option('baz', { type: 'string' })
      .command('format', {
        builder: (argv) =>
          argv.option('bar', { type: 'string' }).command('check', {
            builder: (argv) => {
              return argv.option('foo', { type: 'string' });
            },
            handler: () => {
              // No side effect needed.
            },
          }),
        handler: () => {
          // Not invoked.
        },
      })
      .forge(['format', 'check', '--help']);
    expect(getOutput()).toMatchInlineSnapshot(`
      "Usage: test format check

      Options:
        --help, -h - Show help for the current command  
        --version  - Show the version number for the CLI
        --baz     
        --bar     
        --foo     "
    `);
  });

  it('should print help if command throws', async () => {
    const { getOutput } = mockConsoleLog();
    const originalError = console.error;
    console.error = () => undefined;
    try {
      await expect(
        cli('test')
          .command('foo', {
            builder: (argv) => argv.option('bar', { type: 'string' }),
            handler: () => {
              throw new Error('test');
            },
          })
          .forge(['foo'])
      ).resolves.toMatchObject({ unmatched: [] });
    } finally {
      console.error = originalError;
    }
    expect(getOutput()).toMatchInlineSnapshot(`
      "Usage: test foo

      Options:
        --help, -h - Show help for the current command  
        --version  - Show the version number for the CLI
        --bar     "
    `);
    expect(process.exitCode).toBe(1);
  });

  describe('handler error propagation', () => {
    const swallowStderr = () => {
      const original = console.error;
      console.error = () => undefined;
      return () => {
        console.error = original;
      };
    };

    // Runs forge() with a capturing error handler and returns what it saw.
    async function captureHandlerError(
      app: ReturnType<typeof cli>,
      argv: string[]
    ) {
      let seen: unknown;
      await app
        .errorHandler((e) => {
          seen = e;
        })
        .forge(argv);
      return seen as HandlerExecutionError;
    }

    it('does not call process.exit when a handler throws', async () => {
      const { restore: restoreLog } = mockConsoleLog();
      const restoreErr = swallowStderr();
      const exitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as never);
      try {
        await expect(
          cli('app')
            .command('run', {
              handler: () => {
                throw new Error('boom');
              },
            })
            .forge(['run'])
        ).resolves.toBeDefined();
        expect(exitSpy).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
      } finally {
        exitSpy.mockRestore();
        restoreErr();
        restoreLog();
      }
    });

    it('wraps handler errors in HandlerExecutionError with the original as cause', async () => {
      const original = new Error('underlying failure');
      const seen = await captureHandlerError(
        cli('app').command('run', {
          handler: () => {
            throw original;
          },
        }),
        ['run']
      );
      expect(seen).toBeInstanceOf(HandlerExecutionError);
      expect(seen.command).toBe('app run');
      expect(seen.cause).toBe(original);
    });

    it('resolves once a custom errorHandler accepts the error', async () => {
      const { restore: restoreLog } = mockConsoleLog();
      const restoreErr = swallowStderr();
      try {
        let seen: unknown;
        await expect(
          cli('app')
            .errorHandler((e) => {
              seen = e;
            })
            .command('run', {
              handler: () => {
                throw new Error('kaboom');
              },
            })
            .forge(['run'])
        ).resolves.toBeDefined();
        expect(seen).toBeInstanceOf(HandlerExecutionError);
        expect(((seen as HandlerExecutionError).cause as Error).message).toBe(
          'kaboom'
        );
        // The custom handler accepted it, so the default one never ran.
        expect(process.exitCode).toBeUndefined();
      } finally {
        restoreErr();
        restoreLog();
      }
    });

    it('preserves async handler rejections', async () => {
      const seen = await captureHandlerError(
        cli('app').command('run', {
          handler: async () => {
            await Promise.resolve();
            throw new Error('async kaboom');
          },
        }),
        ['run']
      );
      expect(seen).toBeInstanceOf(HandlerExecutionError);
      expect((seen.cause as Error).message).toBe('async kaboom');
    });

    it('reports the full subcommand path on nested handler failures', async () => {
      const seen = await captureHandlerError(
        cli('app').command('build', {
          builder: (cmd) =>
            cmd.command('release', {
              handler: () => {
                throw new Error('release failed');
              },
            }),
          handler: () => undefined,
        }),
        ['build', 'release']
      );
      expect(seen.command).toBe('app build release');
    });

    it('does not wrap framework "missing command" diagnostics', async () => {
      // demandCommand is a user-facing prompt ("you forgot to specify a
      // command"), not a handler failure. It should still resolve
      // gracefully (print help + exitCode) rather than rejecting.
      const { restore: restoreLog } = mockConsoleLog();
      const restoreErr = swallowStderr();
      try {
        await cli('app')
          .command('run', { handler: () => undefined })
          .demandCommand()
          .forge([]);
        expect(process.exitCode).toBe(1);
      } finally {
        restoreErr();
        restoreLog();
      }
    });
  });

  describe('repeated forge() calls on the same instance', () => {
    it('resets commandChain between forge() calls so a CLI instance can run multiple commands', async () => {
      const calls: string[] = [];
      const app = cli('app')
        .command('init', {
          handler: () => {
            calls.push('init');
          },
        })
        .command('run', {
          handler: () => {
            calls.push('run');
          },
        });

      await app.forge(['init']);
      await app.forge(['run']);
      await app.forge(['init']);

      expect(calls).toEqual(['init', 'run', 'init']);
    });

    it('resets commandChain even after a prior forge() call threw', async () => {
      const { restore } = mockConsoleLog();
      const originalError = console.error;
      console.error = () => undefined;
      try {
        const calls: string[] = [];
        const app = cli('app')
          .command('run', {
            handler: () => {
              calls.push('run');
              throw new Error('boom');
            },
          })
          .command('ok', {
            handler: () => {
              calls.push('ok');
            },
          });

        await app.forge(['run']);
        // Second call must not walk a stale chain from the first one.
        await app.forge(['ok']);
        expect(calls).toEqual(['run', 'ok']);
      } finally {
        console.error = originalError;
        restore();
      }
    });
  });

  it('should support subcommands with positional args', async () => {
    const args = await cli('test')
      .command(
        cli('sub', {
          builder: (argv) => argv.positional('name', { type: 'string' }),
          handler: (args) => args,
        })
      )
      .forge(['sub', 'example', 'fred']);
    expect(args).toMatchInlineSnapshot(`
      {
        "name": "example",
        "unmatched": [
          "fred",
        ],
      }
    `);
  });

  it('should support fluent .handler() method', async () => {
    let receivedArgs: any;
    await cli('test')
      .option('name', { type: 'string' })
      .handler((args) => {
        receivedArgs = args;
      })
      .forge(['--name', 'world']);
    expect(receivedArgs.name).toBe('world');
  });

  it('should pass context to fluent .handler()', async () => {
    let receivedCtx: any;
    await cli('test')
      .handler((_, ctx) => {
        receivedCtx = ctx;
      })
      .forge([]);
    expect(receivedCtx.command).toBeDefined();
  });

  it('should support async fluent .handler()', async () => {
    let ran = false;
    await cli('test')
      .handler(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        ran = true;
      })
      .forge([]);
    expect(ran).toBe(true);
  });

  it('should support async handlers', async () => {
    let ran = false;
    await cli('test')
      .command('foo', {
        builder: (argv) => argv.option('bar', { type: 'string' }),
        handler: async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          ran = true;
        },
      })
      .forge(['foo']);
    expect(ran).toBe(true);
  });

  it('should support requiring subcommands', async () => {
    let ran = false;
    await cli('test')
      .command('foo', {
        builder: (argv) => argv.option('bar', { type: 'string' }),
        handler: () => {
          ran = true;
        },
      })
      .command('$0', {
        handler: () => {
          ran = true;
        },
      })
      .demandCommand()
      .forge([]);

    // With `demandCommand`, no command should be ran. Instead, the help text should be printed.
    expect(ran).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it('should support displaying grouped options in help', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .option('foo', { type: 'string', group: 'Basic' })
      .option('baz', { type: 'string' })
      .option('qux', { type: 'string' })
      .option('quux', { type: 'string' })
      .group('Advanced', ['baz', 'qux'])
      .forge(['--help']);

    expect(getOutput()).toMatchInlineSnapshot(`
      "Usage: test

      Options:
        --help, -h - Show help for the current command  
        --version  - Show the version number for the CLI
        --quux    

      Advanced:
        --baz
        --qux

      Basic:
        --foo"
    `);
  });

  it('should display option aliases in help', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .option('verbose', {
        type: 'boolean',
        alias: ['v'],
        description: 'Enable verbose output',
      })
      .option('output', {
        type: 'string',
        alias: ['o', 'out'],
        description: 'Output path',
      })
      .option('silent', { type: 'boolean' })
      .forge(['--help']);
    expect(getOutput()).toMatchInlineSnapshot(`
      "Usage: test

      Options:
        --help, -h          - Show help for the current command  
        --version           - Show the version number for the CLI
        --verbose, -v       - Enable verbose output              
        --output, -o, --out - Output path                        
        --silent           "
    `);
  });

  it('should not show strip-dashed auto aliases in help', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .option('my-flag', {
        type: 'boolean',
        description: 'A flag',
      })
      .forge(['--help']);
    const output = getOutput();
    expect(output).toContain('--my-flag');
    expect(output).not.toContain('--myFlag');
  });

  it('should hide aliases marked with { hidden: true } in help', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .option('verbose', {
        type: 'boolean',
        alias: ['v', { name: 'loud', hidden: true }],
        description: 'Enable verbose output',
      })
      .forge(['--help']);
    const output = getOutput();
    expect(output).toContain('--verbose');
    expect(output).toContain('-v');
    expect(output).not.toContain('--loud');
  });

  it('should still accept a hidden alias at the argument level', async () => {
    let verbose: boolean | undefined;
    await cli('test')
      .option('verbose', {
        type: 'boolean',
        alias: [{ name: 'loud', hidden: true }],
      })
      .command('$0', {
        handler: (args) => {
          verbose = args.verbose;
        },
      })
      .forge(['--loud']);
    expect(verbose).toBe(true);
  });

  it('should display object option property details in help', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .option('config', {
        type: 'object',
        description: 'App configuration',
        properties: {
          host: {
            type: 'string',
            description: 'Server hostname',
            default: 'localhost',
          },
          port: {
            type: 'number',
            description: 'Server port',
            required: true,
          },
        },
      })
      .forge(['--help']);
    expect(getOutput()).toMatchInlineSnapshot(`
      "Usage: test

      Options:
        --help, -h      - Show help for the current command  
        --version       - Show the version number for the CLI
        --config        - App configuration                  
          --config.host - Server hostname                     [default: localhost]
          --config.port - Server port                         [required]          "
    `);
  });

  it('should display nested object property details in help', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .option('config', {
        type: 'object',
        description: 'App configuration',
        properties: {
          server: {
            type: 'object',
            description: 'Server settings',
            properties: {
              host: {
                type: 'string',
                description: 'Hostname',
                default: 'localhost',
              },
              port: {
                type: 'number',
                description: 'Port number',
              },
            },
          },
          debug: {
            type: 'boolean',
            description: 'Enable debug mode',
          },
        },
      })
      .forge(['--help']);
    expect(getOutput()).toMatchInlineSnapshot(`
      "Usage: test

      Options:
        --help, -h             - Show help for the current command  
        --version              - Show the version number for the CLI
        --config               - App configuration                  
          --config.server      - Server settings                    
          --config.server.host - Hostname                            [default: localhost]
          --config.server.port - Port number                        
          --config.debug       - Enable debug mode                  "
    `);
  });

  it('should display oneOf object property sub-properties in help', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .option('filter', {
        type: 'object',
        description: 'Filter criteria',
        properties: {
          prs: {
            type: 'oneOf',
            description: 'PR count filter',
            valueTypes: [
              {
                type: 'object',
                properties: {
                  min: { type: 'number', description: 'Minimum PRs' },
                  max: { type: 'number', description: 'Maximum PRs' },
                },
              },
              { type: 'string' },
            ],
          } as any,
        },
      })
      .forge(['--help']);
    expect(getOutput()).toMatchInlineSnapshot(`
      "Usage: test

      Options:
        --help, -h         - Show help for the current command  
        --version          - Show the version number for the CLI
        --filter           - Filter criteria                    
          --filter.prs     - PR count filter                     [object|string]
          --filter.prs.min - Minimum PRs                        
          --filter.prs.max - Maximum PRs                        "
    `);
  });

  it('should display top-level oneOf with object valueType properties in help', async () => {
    const { getOutput } = mockConsoleLog();
    await cli('test')
      .option('value', {
        type: 'oneOf',
        description: 'A flexible value',
        valueTypes: [
          {
            type: 'object',
            properties: {
              host: { type: 'string', description: 'Hostname' },
              port: { type: 'number', description: 'Port', default: 8080 },
            },
          },
          { type: 'string' },
        ],
      } as any)
      .forge(['--help']);
    expect(getOutput()).toMatchInlineSnapshot(`
      "Usage: test

      Options:
        --help, -h     - Show help for the current command  
        --version      - Show the version number for the CLI
        --value        - A flexible value                    [object|string]
          --value.host - Hostname                           
          --value.port - Port                                [default: 8080]"
    `);
  });

  it('should run middlewares before command handlers', async () => {
    const executionOrder: string[] = [];
    await cli('test')
      .middleware((args) => {
        executionOrder.push('middleware1');
        return args;
      })
      .middleware((args) => {
        executionOrder.push('middleware2');
        return args;
      })
      .command('foo', {
        builder: (argv) =>
          argv.middleware((args) => {
            executionOrder.push('middleware3');
            return args;
          }),
        handler: () => {
          executionOrder.push('foo handler');
        },
      })
      .command('bar', {
        builder: (argv) =>
          argv.middleware((args) => {
            executionOrder.push('middleware4');
            return args;
          }),
        handler: () => {
          executionOrder.push('bar handler');
        },
      })
      .forge(['foo']);

    expect(executionOrder).toEqual([
      // middlewares first, only for the command being executed
      'middleware1',
      'middleware2',
      'middleware3',
      // then the handler
      'foo handler',

      // NO:
      // - middlewares for the 'bar' command
      // - 'bar' handler
    ]);
  });

  it('should run root command builder before child command handlers', async () => {
    let ran = false;
    const parsed = await cli('test', {
      builder: (argv) => {
        ran = true;
        return argv
          .option('boo', {
            type: 'boolean',
          })
          .middleware((args) => {
            return { ...args, injected: 'from-root-builder' };
          });
      },
      handler: () => {
        // No-op
      },
    })
      .command('foo', {
        handler: (args) => {
          // The root command's builder middleware should have run,
          // injecting the 'injected' property.
          expect(args.injected).toBe('from-root-builder');
        },
      })
      .forge(['foo']);

    expect(ran).toBe(true);
    expect(parsed.injected).toBe('from-root-builder');
  });

  it('should support strict mode', async () => {
    const mock = mockConsoleLog();

    try {
      await cli('test')
        .strict()
        .option('foo', { type: 'string' })
        .forge(['--foo', 'hello', '--unknown', 'arg']);
    } catch {
      // Expected to throw
    }

    const output = mock.getOutput();
    expect(output).toContain('Unknown argument: --unknown');
    expect(output).toContain('Unknown argument: arg');
    mock.restore();
  });

  it('should suggest the closest subcommand for a typoed positional in strict mode', async () => {
    const mock = mockConsoleLog();

    try {
      await cli('test')
        .strict()
        .command('serve', {
          builder: (argv) => argv,
          handler: () => {
            // noop
          },
        })
        .command('build', {
          builder: (argv) => argv,
          handler: () => {
            // noop
          },
        })
        .forge(['sevre']);
    } catch {
      // Expected to throw
    }

    const output = mock.getOutput();
    expect(output).toContain('Unknown argument: sevre');
    expect(output).toContain("did you mean 'serve'");
    mock.restore();
  });

  it('should suggest closest subcommand at nested command level', async () => {
    const mock = mockConsoleLog();

    try {
      await cli('test')
        .strict()
        .command('db', {
          builder: (argv) =>
            argv
              .command('migrate', {
                builder: (a) => a,
                handler: () => {
                  // noop
                },
              })
              .command('seed', {
                builder: (a) => a,
                handler: () => {
                  // noop
                },
              }),
          handler: () => {
            // noop
          },
        })
        .forge(['db', 'migrat']);
    } catch {
      // Expected to throw
    }

    const output = mock.getOutput();
    expect(output).toContain('Unknown argument: migrat');
    expect(output).toContain("did you mean 'migrate'");
    mock.restore();
  });

  it('should suggest the closest option for an unknown flag', async () => {
    const mock = mockConsoleLog();

    try {
      await cli('test')
        .strict()
        .command('serve', {
          builder: (argv) => argv.option('port', { type: 'number' }),
          handler: () => {
            // noop
          },
        })
        .forge(['serve', '--prt']);
    } catch {
      // Expected to throw
    }

    const output = mock.getOutput();
    expect(output).toContain('Unknown argument: --prt');
    expect(output).toContain("did you mean '--port'");
    mock.restore();
  });

  it('should allow disabling strict mode via .strict(false)', async () => {
    let captured: any;

    await cli('test')
      .strict(false)
      .option('foo', { type: 'string' })
      .command('$0', {
        builder: (args) => args,
        handler: (args) => {
          captured = args;
        },
      })
      .forge(['--foo', 'hello', '--unknown', 'arg']);

    expect(captured.foo).toBe('hello');
    expect(captured.unmatched).toEqual(['--unknown', 'arg']);
  });

  it('should not let a short flag group swallow the tokens that follow it', async () => {
    let captured: any;

    await cli('test')
      .option('verbose', { type: 'boolean', alias: ['v'] })
      .command('start', {
        builder: (argv) =>
          argv
            .option('force', { type: 'boolean', alias: ['f'] })
            .option('title', { type: 'string', alias: ['t'] }),
        handler: (args) => {
          captured = args;
        },
      })
      .forge(['start', '-vf', '--title', 'T']);

    expect(captured).toMatchObject({
      verbose: true,
      force: true,
      title: 'T',
    });
  });

  it('should bind trailing characters of a group to its value-taking member', async () => {
    let captured: any;

    // A multi-character alias resolves against the merged root + subcommand
    // option set when typed with a single dash, so `-prc` reads as `-p rc`.
    await cli('test')
      .command('start', {
        builder: (argv) =>
          argv
            .option('primary-checkout', { type: 'string', alias: ['prc'] })
            .option('prompt', { type: 'string', alias: ['p'] })
            .option('repo', { type: 'array', items: 'string', alias: ['r'] }),
        handler: (args) => {
          captured = args;
        },
      })
      .forge(['start', '-prc', 'fresh-checkout']);

    expect(captured.prompt).toBe('rc');
    expect(captured['primary-checkout']).toBeUndefined();
  });

  it('should report the unresolved character of a short flag group and suggest the alias it came from', async () => {
    const mock = mockConsoleLog();

    // Same collision, but every member is a flag, so the group is legal and
    // only the character that resolves to nothing is reported.
    try {
      await cli('test')
        .strict()
        .command('start', {
          builder: (argv) =>
            argv
              .option('primary-checkout', { type: 'string', alias: ['prc'] })
              .option('prompt', { type: 'boolean', alias: ['p'] })
              .option('repo', { type: 'boolean', alias: ['r'] }),
          handler: () => {
            // noop
          },
        })
        .forge(['start', '-prc']);
    } catch {
      // Expected to throw
    }

    const output = mock.getOutput();
    expect(output).toContain('Unknown argument: -c (in -prc)');
    expect(output).toContain("did you mean '--prc'");
    mock.restore();
  });

  it('should allow turning individual strict checks off', async () => {
    let captured: any;

    await cli('test')
      .strict({ unknownArguments: false })
      .option('foo', { type: 'string' })
      .command('$0', {
        builder: (args) => args,
        handler: (args) => {
          captured = args;
        },
      })
      .forge(['--foo', 'hello', 'stray']);

    expect(captured.foo).toBe('hello');
    expect(captured.unmatched).toEqual(['stray']);
  });

  it('should run parent middleware before evaluating child command handler', async () => {
    const executionOrder: string[] = [];
    let handlerArgs: any;

    await cli('test')
      .option('count', { type: 'number' })
      .middleware((args) => {
        executionOrder.push('parent middleware');
        return { ...args, injected: 'from-parent' };
      })
      .command('child', {
        builder: (argv) =>
          argv.option('name', { type: 'string' }).middleware((args) => {
            executionOrder.push('child middleware');
            return args;
          }),
        handler: (args) => {
          executionOrder.push('child handler');
          handlerArgs = args;
        },
      })
      .forge(['child', '--name', 'test', '--count', '5']);

    expect(executionOrder).toEqual([
      'parent middleware',
      'child middleware',
      'child handler',
    ]);
    // Parent middleware's injected value should be visible to the child handler
    expect(handlerArgs.injected).toBe('from-parent');
    expect(handlerArgs.name).toBe('test');
    expect(handlerArgs.count).toBe(5);
  });

  it('should run parent middleware before deeply nested child commands', async () => {
    const executionOrder: string[] = [];

    await cli('test')
      .middleware((args) => {
        executionOrder.push('root middleware');
        return args;
      })
      .command('parent', {
        builder: (argv) =>
          argv
            .middleware((args) => {
              executionOrder.push('parent middleware');
              return args;
            })
            .command('child', {
              builder: (argv) =>
                argv.middleware((args) => {
                  executionOrder.push('child middleware');
                  return args;
                }),
              handler: () => {
                executionOrder.push('child handler');
              },
            }),
        handler: () => {
          executionOrder.push('parent handler');
        },
      })
      .forge(['parent', 'child']);

    expect(executionOrder).toEqual([
      'root middleware',
      'parent middleware',
      'child middleware',
      'child handler',
    ]);
  });

  it('should support async middleware and await it before proceeding', async () => {
    const executionOrder: string[] = [];
    let handlerArgs: any;

    await cli('test')
      .option('name', { type: 'string' })
      .middleware(async (args) => {
        // Simulate an async operation (e.g., fetching config, validating tokens)
        await new Promise((resolve) => setTimeout(resolve, 10));
        executionOrder.push('async root middleware');
        return { ...args, token: 'resolved-token' };
      })
      .command('run', {
        builder: (argv) =>
          argv.middleware(async (args) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            executionOrder.push('async child middleware');
            return { ...args, session: 'resolved-session' };
          }),
        handler: (args) => {
          executionOrder.push('handler');
          handlerArgs = args;
        },
      })
      .forge(['run', '--name', 'test']);

    expect(executionOrder).toEqual([
      'async root middleware',
      'async child middleware',
      'handler',
    ]);
    expect(handlerArgs.name).toBe('test');
    expect(handlerArgs.token).toBe('resolved-token');
    expect(handlerArgs.session).toBe('resolved-session');
  });

  it('should not run coerce for flags that are not passed', async () => {
    const coerceCalls: string[] = [];
    let handlerArgs: any;

    await cli('test')
      .command('$0', {
        builder: (argv) =>
          argv
            .option('provided', {
              type: 'string',
              coerce: (val) => {
                console.trace();
                coerceCalls.push('provided');
                return val.toUpperCase();
              },
            })
            .option('omitted', {
              type: 'string',
              coerce: (val) => {
                coerceCalls.push('omitted');
                return val.toUpperCase();
              },
            }),
        handler: (args) => {
          handlerArgs = args;
        },
      })
      .forge(['--provided', 'hello']);

    // Only the provided flag should have its coerce function called
    expect(coerceCalls).toEqual(['provided']);
    expect(handlerArgs.provided).toBe('HELLO');
    expect(handlerArgs.omitted).toBeUndefined();
  });

  it('should not run coerce on default values for non-object options', async () => {
    const coerceCalls: string[] = [];
    let handlerArgs: any;

    await cli('test')
      .command('$0', {
        builder: (argv) =>
          argv.option('flag', {
            type: 'string',
            default: 'default-value',
            coerce: (val) => {
              coerceCalls.push(val);
              return val.toUpperCase();
            },
          }),
        handler: (args) => {
          handlerArgs = args;
        },
      })
      .forge([]);

    // Coerce should not be called when the flag falls back to its default
    expect(coerceCalls).toEqual([]);
    // The default value should be used as-is, without coercion
    expect(handlerArgs.flag).toBe('default-value');
  });

  describe('init hooks', () => {
    it('should run init hook before command resolution', async () => {
      let handlerCalled = false;
      await cli('test')
        .option('config', { type: 'string' })
        .init(async (app, args) => {
          expect(args.config).toBe('test.json');
          app.command('serve', {
            handler: () => {
              handlerCalled = true;
            },
          });
        })
        .forge(['--config', 'test.json', 'serve']);
      expect(handlerCalled).toBe(true);
    });

    it('should run multiple init hooks sequentially', async () => {
      const order: number[] = [];
      await cli('test')
        .option('config', { type: 'string' })
        .init(async (app) => {
          order.push(1);
          app.command('first', {
            handler: () => {
              /* noop */
            },
          });
        })
        .init(async (app) => {
          order.push(2);
          app.command('second', {
            handler: () => {
              /* noop */
            },
          });
        })
        .forge(['first']);
      expect(order).toEqual([1, 2]);
    });

    it('should skip init phase when no init hooks are registered', async () => {
      let handlerCalled = false;
      await cli('test')
        .option('name', { type: 'string' })
        .command('$0', {
          handler: (args) => {
            handlerCalled = true;
            expect(args.name).toBe('world');
          },
        })
        .forge(['--name', 'world']);
      expect(handlerCalled).toBe(true);
    });

    it('should support async init hooks', async () => {
      let resolved = false;
      await cli('test')
        .init(async (app) => {
          await new Promise((r) => setTimeout(r, 10));
          resolved = true;
          app.command('run', {
            handler: () => {
              /* noop */
            },
          });
        })
        .forge(['run']);
      expect(resolved).toBe(true);
    });

    it('should handle init hook errors through error handler', async () => {
      let caughtError: any;
      try {
        await cli('test')
          .errorHandler((e) => {
            caughtError = e;
          })
          .init(async () => {
            throw new Error('init failed');
          })
          .forge([]);
      } catch {
        // withErrorHandlers re-throws after invoking handlers
      }
      expect(caughtError).toBeDefined();
      expect(caughtError.message).toBe('init failed');
    });

    it('should be able to be specified in `builder`', async () => {
      let initRan = false;
      const app = cli('foo', {
        builder: (cli) =>
          cli.init(() => {
            initRan = true;
          }),
        handler: () => {
          /* noop */
        },
      });
      await app.forge();
      expect(initRan).toBeTruthy();
    });

    it('should run middleware before init hooks', async () => {
      let initReceivedArgs: any;
      let handlerArgs: any;
      await cli('app')
        .option('env', { type: 'string' })
        .middleware((args: any) => ({
          ...args,
          computed: `${args.env}-computed`,
        }))
        .init((app, args: any) => {
          initReceivedArgs = { ...args };
          if (args.computed === 'prod-computed') {
            app.command('deploy', {
              handler: (a) => {
                handlerArgs = a;
              },
            });
          }
        })
        .forge(['--env', 'prod', 'deploy']);

      expect(initReceivedArgs.computed).toBe('prod-computed');
      expect(handlerArgs).toBeDefined();
      expect(handlerArgs.env).toBe('prod');
    });

    it('should work after async middleware', async () => {
      const app = cli('foo', {
        builder: (argv) =>
          argv
            .middleware(async (args) => {
              const newPromise = new Promise((res) => setImmediate(res));
              await newPromise;
              (args as any)['middleware-ran'] = true;
            })
            .init((cli) => {
              cli.option('bar', {
                type: 'boolean',
              });
            }),
      });
      const parsed = await app.forge(['--bar']);
      expect(parsed).toMatchInlineSnapshot(`
        {
          "bar": true,
          "middleware-ran": true,
          "unmatched": [],
        }
      `);
    });
  });

  describe('subcommand init hooks', () => {
    it('should run init hooks registered in a subcommand builder', async () => {
      let initRan = false;
      const parsed = await cli('app')
        .command('serve', {
          builder: (cmd) =>
            cmd.option('port', { type: 'number' }).init((subcli) => {
              initRan = true;
              subcli.option('dynamic', { type: 'string' });
            }),
          handler: () => {
            // noop
          },
        })
        .forge(['serve', '--port', '8080', '--dynamic', 'hello']);

      expect(initRan).toBe(true);
      // parsed's typing is missing these flags since they
      // are not on the root path, but they should be returned nonetheless
      expect((parsed as unknown as { port: number }).port).toBe(8080);
      expect((parsed as unknown as { dynamic: string }).dynamic).toBe('hello');
    });

    it('should pass current parsed args to subcommand init hooks', async () => {
      let initArgs: any;
      await cli('app')
        .option('verbose', { type: 'boolean' })
        .command('deploy', {
          builder: (cmd) =>
            cmd.option('target', { type: 'string' }).init((_cli, args) => {
              initArgs = { ...args };
            }),
          handler: () => {
            /* noop */
          },
        })
        // Note: command name must come before boolean flags to avoid
        // the boolean parser consuming it as a value
        .forge(['deploy', '--verbose', '--target', 'aws']);

      expect(initArgs.verbose).toBe(true);
      expect(initArgs.target).toBe('aws');
    });

    it('should support nested subcommand init hooks', async () => {
      const hookOrder: string[] = [];
      let handlerArgs: any;
      await cli('app')
        .command('db', {
          builder: (cmd) =>
            cmd
              .init(() => {
                hookOrder.push('db');
              })
              .command('migrate', {
                builder: (sub) =>
                  sub.option('direction', { type: 'string' }).init((subcli) => {
                    hookOrder.push('migrate');
                    subcli.option('dry-run', { type: 'boolean' });
                  }),
                handler: (args) => {
                  handlerArgs = args;
                },
              }),
          handler: () => {
            /* noop */
          },
        })
        .forge(['db', 'migrate', '--direction', 'up', '--dry-run']);

      expect(hookOrder).toEqual(['db', 'migrate']);
      expect(handlerArgs.direction).toBe('up');
      expect(handlerArgs['dry-run']).toBe(true);
    });

    it('should work when both root and subcommand have init hooks', async () => {
      const hookOrder: string[] = [];
      let handlerArgs: any;
      await cli('app')
        .option('config', { type: 'string' })
        .init((app) => {
          hookOrder.push('root');
          app.command('serve', {
            builder: (cmd) =>
              cmd.option('port', { type: 'number' }).init((subcli) => {
                hookOrder.push('serve');
                subcli.option('hot-reload', { type: 'boolean' });
              }),
            handler: (args) => {
              handlerArgs = args;
            },
          });
        })
        .forge([
          '--config',
          'app.json',
          'serve',
          '--port',
          '3000',
          '--hot-reload',
        ]);

      expect(hookOrder).toEqual(['root', 'serve']);
      expect(handlerArgs.config).toBe('app.json');
      expect(handlerArgs.port).toBe(3000);
      expect(handlerArgs['hot-reload']).toBe(true);
    });
  });

  describe('middleware deduplication', () => {
    it('should not run the same middleware twice when registered with same reference', async () => {
      let callCount = 0;
      const mw = (args: any) => {
        callCount++;
        return args;
      };
      await cli('test')
        .middleware(mw)
        .middleware(mw)
        .command('run', {
          handler: () => {
            /* noop */
          },
        })
        .forge(['run']);
      expect(callCount).toBe(1);
    });

    it('should run different middleware functions even with same body', async () => {
      const calls: string[] = [];
      const mw1 = (args: any) => {
        calls.push('mw1');
        return args;
      };
      const mw2 = (args: any) => {
        calls.push('mw2');
        return args;
      };
      await cli('test')
        .middleware(mw1)
        .middleware(mw2)
        .command('run', {
          handler: () => {
            /* noop */
          },
        })
        .forge(['run']);
      expect(calls).toEqual(['mw1', 'mw2']);
    });

    it('should preserve middleware insertion order', async () => {
      const order: number[] = [];
      const mw1 = (args: any) => {
        order.push(1);
        return args;
      };
      const mw2 = (args: any) => {
        order.push(2);
        return args;
      };
      const mw3 = (args: any) => {
        order.push(3);
        return args;
      };
      await cli('test')
        .middleware(mw1)
        .middleware(mw2)
        .middleware(mw3)
        .middleware(mw1) // duplicate — should not change order
        .command('run', {
          handler: () => {
            /* noop */
          },
        })
        .forge(['run']);
      expect(order).toEqual([1, 2, 3]);
    });

    it('should deduplicate middleware across parent and child commands', async () => {
      let callCount = 0;
      const sharedMw = (args: any) => {
        callCount++;
        return args;
      };
      await cli('test')
        .middleware(sharedMw)
        .command('child', {
          builder: (cmd) => cmd.middleware(sharedMw),
          handler: () => {
            /* noop */
          },
        })
        .forge(['child']);
      expect(callCount).toBe(1);
    });
  });

  describe('integration: init hooks + composable builders + middleware dedup', () => {
    it('should support the full plugin loading pattern', async () => {
      // Simulates: my-app --config with-plugins plugin-cmd --watch --verbose
      // 1. Lenient parse matches --config and --verbose (registered on parent)
      // 2. Init hook reads config, registers plugin-cmd
      // 3. Re-parse resolves 'plugin-cmd --watch' from unmatched tokens
      let handlerArgs: any;
      let mwCallCount = 0;
      const sharedMw = (args: any) => {
        mwCallCount++;
        return args;
      };

      await cli('app')
        .option('config', { type: 'string' })
        .option('verbose', { type: 'boolean', alias: ['v'] })
        .middleware(sharedMw)
        .init(async (app, args) => {
          expect(args.config).toBe('with-plugins');
          expect(args.verbose).toBe(true);
          // Plugin commands register options via builder so they work with
          // the shared parser during command resolution
          app.command('plugin-cmd', {
            builder: (cmd) =>
              cmd.middleware(sharedMw).option('watch', { type: 'boolean' }),
            handler: (a) => {
              handlerArgs = a;
            },
          });
        })
        .forge([
          '--config',
          'with-plugins',
          'plugin-cmd',
          '--watch',
          '--verbose',
        ]);

      expect(handlerArgs).toBeDefined();
      expect(handlerArgs.config).toBe('with-plugins');
      expect(handlerArgs.verbose).toBe(true);
      expect(handlerArgs.watch).toBe(true);
      // Shared middleware should only run once despite being on parent and plugin
      expect(mwCallCount).toBe(1);
    });

    it('should handle init hooks that register options consumed in re-parse', async () => {
      let handlerArgs: any;
      await cli('app')
        .option('config', { type: 'string' })
        .init(async (app) => {
          // Init hook adds a new option that was previously unmatched
          app.option('extra', { type: 'string' });
        })
        .command('$0', {
          handler: (a) => {
            handlerArgs = a;
          },
        })
        .forge(['--config', 'test.json', '--extra', 'bonus']);

      expect(handlerArgs.config).toBe('test.json');
      expect(handlerArgs.extra).toBe('bonus');
    });

    it('should pass only matched args to init hooks, not unmatched tokens', async () => {
      let initArgs: any;
      await cli('app')
        .option('config', { type: 'string' })
        .init(async (app, args) => {
          initArgs = { ...args };
          app.command('deploy', {
            builder: (cmd) => cmd.option('target', { type: 'string' }),
            handler: () => {
              /* noop */
            },
          });
        })
        .forge(['--config', 'prod.json', 'deploy', '--target', 'aws']);

      expect(initArgs.config).toBe('prod.json');
      // 'deploy' and '--target' should be in unmatched, not as parsed args
      expect(initArgs.target).toBeUndefined();
    });

    it('should merge env/default values from lenient parse with re-parse results', async () => {
      let handlerArgs: any;
      process.env['APP_VERBOSE'] = 'true';
      process.env['APP_CONFIG'] = 'from-env.json';
      try {
        await cli('app')
          .env('APP')
          .option('verbose', { type: 'boolean' })
          .option('config', { type: 'string' })
          .init(async (app, args) => {
            // env vars should be populated even in lenient parse
            expect(args.verbose).toBe(true);
            expect(args.config).toBe('from-env.json');
            app.command('run', {
              handler: (a) => {
                handlerArgs = a;
              },
            });
          })
          .forge(['run']);
      } finally {
        delete process.env['APP_VERBOSE'];
        delete process.env['APP_CONFIG'];
      }

      expect(handlerArgs.verbose).toBe(true);
      expect(handlerArgs.config).toBe('from-env.json');
    });

    it('should merge default values from lenient parse with re-parse results', async () => {
      let handlerArgs: any;
      await cli('app')
        .option('verbose', { type: 'boolean', default: false })
        .option('config', { type: 'string', default: 'default.json' })
        .init(async (app, args) => {
          expect(args.verbose).toBe(false);
          expect(args.config).toBe('default.json');
          app.command('run', {
            handler: (a) => {
              handlerArgs = a;
            },
          });
        })
        .forge(['run']);

      expect(handlerArgs.verbose).toBe(false);
      expect(handlerArgs.config).toBe('default.json');
    });
  });

  describe('positional arguments with subcommands', () => {
    // CLI shape: app [file] <lint|test>
    // The parser tries subcommand lookup (via unmatchedParser) before
    // consuming tokens as positional arguments. This allows subcommand
    // names to take priority, with non-matching tokens falling through
    // to positional matching.

    function buildTestCli() {
      return cli('app')
        .positional('file', { type: 'string' })
        .command('lint', {
          builder: (cmd) =>
            cmd.option('fix', { type: 'boolean', default: false }),
          handler: (args) => args,
        })
        .command('test', {
          builder: (cmd) =>
            cmd.option('watch', { type: 'boolean', default: false }),
          handler: (args) => args,
        });
    }

    it('should run subcommand when only subcommand name is given: `app lint`', async () => {
      // `app lint` → 'lint' recognized as subcommand, file stays undefined
      const result = (await buildTestCli().forge(['lint'])) as any;
      expect(result.file).toBeUndefined();
      expect(result.fix).toBe(false);
    });

    it('should run subcommand when positional follows it: `app lint myfile`', async () => {
      // `app lint myfile` → 'lint' recognized as subcommand,
      // 'myfile' consumed as file positional
      const result = (await buildTestCli().forge(['lint', 'myfile'])) as any;
      expect(result.file).toBe('myfile');
      expect(result.fix).toBe(false);
    });

    it('should run subcommand with its own flags: `app test --watch`', async () => {
      // `app test --watch` → 'test' recognized as subcommand,
      // --watch parsed by the test subcommand
      const result = (await buildTestCli().forge(['test', '--watch'])) as any;
      expect(result.watch).toBe(true);
      expect(result.file).toBeUndefined();
    });

    it('should run subcommand when string flags precede it: `app --config x lint`', async () => {
      // `app --config x lint` → --config parsed as flag consuming 'x',
      // 'lint' recognized as subcommand (not consumed by positional)
      const result = (await cli('app')
        .option('config', { type: 'string' })
        .positional('file', { type: 'string' })
        .command('lint', {
          builder: (cmd) =>
            cmd.option('fix', { type: 'boolean', default: false }),
          handler: (args) => args,
        })
        .forge(['--config', 'app.json', 'lint'])) as any;

      expect(result.config).toBe('app.json');
      expect(result.fix).toBe(false);
      expect(result.file).toBeUndefined();
    });

    it('should run subcommand when boolean flags precede it: `app --verbose lint`', async () => {
      // `app --verbose lint` → --verbose set to true (no value consumed),
      // 'lint' recognized as subcommand
      const result = (await cli('app')
        .option('verbose', { type: 'boolean', default: false })
        .positional('file', { type: 'string' })
        .command('lint', {
          builder: (cmd) =>
            cmd.option('fix', { type: 'boolean', default: false }),
          handler: (args) => args,
        })
        .forge(['--verbose', 'lint'])) as any;

      expect(result.verbose).toBe(true);
      expect(result.fix).toBe(false);
      expect(result.file).toBeUndefined();
    });

    it('should parse positional before subcommand: `app myfile lint`', async () => {
      // `app myfile lint` → 'myfile' not a subcommand, consumed as file,
      // 'lint' recognized as subcommand
      const result = (await buildTestCli().forge(['myfile', 'lint'])) as any;
      expect(result.file).toBe('myfile');
      expect(result.fix).toBe(false);
    });

    it('should parse positional and subcommand with flags: `app myfile test --watch`', async () => {
      // `app myfile test --watch` → 'myfile' consumed as file,
      // 'test' recognized as subcommand, --watch parsed by test
      const result = (await buildTestCli().forge([
        'myfile',
        'test',
        '--watch',
      ])) as any;
      expect(result.file).toBe('myfile');
      expect(result.watch).toBe(true);
    });
  });

  describe('prompt providers', () => {
    it('should register a prompt provider via withPromptProvider', () => {
      const provider: PromptProvider = {
        prompt: async () => 'test-value',
      };
      const app = cli('test').withPromptProvider(provider);
      // Should return CLI for chaining
      expect(app).toBeDefined();
    });

    it('should throw if provider has neither prompt nor promptBatch', () => {
      expect(() => {
        cli('test').withPromptProvider({} as any);
      }).toThrow(/must implement at least one of/);
    });

    it('should store prompt config from option registration', () => {
      const app = cli('test')
        .option('name', { type: 'string', prompt: true })
        .option('age', { type: 'number', prompt: 'How old are you?' })
        .option('debug', { type: 'boolean' });

      const internal = app as unknown as InternalCLI;
      expect(internal.promptConfigs.get('name')).toBe(true);
      expect(internal.promptConfigs.get('age')).toBe('How old are you?');
      expect(internal.promptConfigs.has('debug')).toBe(false);
    });

    it('should store prompt config from positional registration', () => {
      const app = cli('test')
        .positional('file', { type: 'string', prompt: 'Which file?' });

      const internal = app as unknown as InternalCLI;
      expect(internal.promptConfigs.get('file')).toBe('Which file?');
    });

    it('should not store prompt config when prompt is not provided', () => {
      const app = cli('test')
        .option('name', { type: 'string' });

      const internal = app as unknown as InternalCLI;
      expect(internal.promptConfigs.size).toBe(0);
    });

    it('should store prompt callback config', () => {
      const promptFn = () => 'Enter value';
      const app = cli('test')
        .option('token', { type: 'string', prompt: promptFn });

      const internal = app as unknown as InternalCLI;
      expect(internal.promptConfigs.get('token')).toBe(promptFn);
    });

    it('should propagate prompt providers to subcommands', async () => {
      const prompted: string[] = [];
      const provider: PromptProvider = {
        prompt: async (option) => {
          prompted.push(option.name);
          return 'value';
        },
      };

      const app = cli('test')
        .withPromptProvider(provider)
        .command('sub', {
          builder: (cmd) =>
            cmd.option('name', { type: 'string', required: true }),
          handler: () => {},
        });

      await app.forge(['sub']);
      expect(prompted).toContain('name');
    });
  });

  describe('prompt resolution in forge', () => {
    it('should prompt for required options with no value when provider exists', async () => {
      const prompted: string[] = [];
      const provider: PromptProvider = {
        prompt: async (option) => {
          prompted.push(option.name);
          return option.name === 'name' ? 'Alice' : 42;
        },
      };

      const app = cli('test', {
        handler: () => {},
      })
        .option('name', { type: 'string', required: true })
        .option('age', { type: 'number', required: true })
        .withPromptProvider(provider);

      await app.forge([]);
      expect(prompted).toContain('name');
      expect(prompted).toContain('age');
    });

    it('should not prompt for options with values already provided', async () => {
      const prompted: string[] = [];
      const provider: PromptProvider = {
        prompt: async (option) => {
          prompted.push(option.name);
          return 'value';
        },
      };

      const app = cli('test', {
        handler: () => {},
      })
        .option('name', { type: 'string', required: true })
        .withPromptProvider(provider);

      await app.forge(['--name', 'Bob']);
      expect(prompted).not.toContain('name');
    });

    it('should prompt when prompt is true even if not required', async () => {
      const prompted: string[] = [];
      const provider: PromptProvider = {
        prompt: async (option) => {
          prompted.push(option.name);
          return 'value';
        },
      };

      const app = cli('test', {
        handler: () => {},
      })
        .option('name', { type: 'string', prompt: true })
        .withPromptProvider(provider);

      await app.forge([]);
      expect(prompted).toContain('name');
    });

    it('should still prompt when prompt is true even if value already provided', async () => {
      const prompted: string[] = [];
      let handlerArgs: any;
      const provider: PromptProvider = {
        prompt: async (option) => {
          prompted.push(option.name);
          return 'prompted-value';
        },
      };

      const app = cli('test', {
        handler: (args) => {
          handlerArgs = args;
        },
      })
        .option('name', { type: 'string', prompt: true })
        .withPromptProvider(provider);

      await app.forge(['--name', 'cli-value']);
      expect(prompted).toContain('name');
      expect(handlerArgs.name).toBe('prompted-value');
    });

    it('should not prompt when prompt is false even if required', async () => {
      const prompted: string[] = [];
      const provider: PromptProvider = {
        prompt: async (option) => {
          prompted.push(option.name);
          return 'value';
        },
      };

      const app = cli('test', {
        handler: () => {},
      })
        .option('name', { type: 'string', required: true, prompt: false })
        .withPromptProvider(provider);

      // This will throw due to required validation, but should not prompt
      await expect(app.forge([])).rejects.toThrow();
      expect(prompted).not.toContain('name');
    });

    it('should use prompt callback to resolve config', async () => {
      const prompted: string[] = [];
      const provider: PromptProvider = {
        prompt: async (option) => {
          prompted.push(option.name);
          return 'value';
        },
      };

      const app = cli('test', {
        handler: () => {},
      })
        .option('token', {
          type: 'string',
          prompt: (args: any) => (args.authFile ? false : 'Enter token'),
        })
        .withPromptProvider(provider);

      await app.forge([]);
      expect(prompted).toContain('token');
    });

    it('should throw when prompting needed but no provider registered', async () => {
      const app = cli('test', {
        handler: () => {},
      })
        .option('name', { type: 'string', prompt: true });

      await expect(app.forge([])).rejects.toThrow(/no prompt provider/i);
    });

    it('should use filtered providers before fallback providers', async () => {
      const calls: Array<{ provider: string; option: string }> = [];
      const filteredProvider: PromptProvider = {
        filter: (name) => name === 'secret',
        prompt: async (option) => {
          calls.push({ provider: 'filtered', option: option.name });
          return 'secret-value';
        },
      };
      const fallbackProvider: PromptProvider = {
        prompt: async (option) => {
          calls.push({ provider: 'fallback', option: option.name });
          return 'fallback-value';
        },
      };

      const app = cli('test', {
        handler: () => {},
      })
        .option('name', { type: 'string', prompt: true })
        .option('secret', { type: 'string', prompt: true })
        .withPromptProvider(filteredProvider)
        .withPromptProvider(fallbackProvider);

      await app.forge([]);
      expect(calls).toContainEqual({ provider: 'filtered', option: 'secret' });
      expect(calls).toContainEqual({ provider: 'fallback', option: 'name' });
    });

    it('should prefer promptBatch over prompt when available', async () => {
      let batchCalled = false;
      const provider: PromptProvider = {
        promptBatch: async (options) => {
          batchCalled = true;
          const result: Record<string, unknown> = {};
          for (const opt of options) {
            result[opt.name] = 'batch-value';
          }
          return result;
        },
        prompt: async () => {
          throw new Error('Should not be called when promptBatch exists');
        },
      };

      const app = cli('test', {
        handler: () => {},
      })
        .option('a', { type: 'string', prompt: true })
        .option('b', { type: 'string', prompt: true })
        .withPromptProvider(provider);

      await app.forge([]);
      expect(batchCalled).toBe(true);
    });

    it('should prompt, inject values, and pass validation', async () => {
      let handlerArgs: any;
      const provider: PromptProvider = {
        promptBatch: async (options) => {
          const results: Record<string, unknown> = {};
          for (const opt of options) {
            if (opt.config.type === 'number') {
              results[opt.name] = 42;
            } else {
              results[opt.name] = 'prompted-' + opt.name;
            }
          }
          return results;
        },
      };

      const app = cli('test', {
        handler: (args) => {
          handlerArgs = args;
        },
      })
        .option('name', { type: 'string', required: true })
        .option('port', { type: 'number', prompt: 'Which port?' })
        .option('verbose', { type: 'boolean', default: false })
        .withPromptProvider(provider);

      await app.forge([]);

      expect(handlerArgs.name).toBe('prompted-name');
      expect(handlerArgs.port).toBe(42);
      expect(handlerArgs.verbose).toBe(false); // default, not prompted
    });
  });

  describe('help customization', () => {
    it('should support disabling --help', async () => {
      const { getOutput } = mockConsoleLog();
      let handlerRan = false;
      await cli('test')
        .help(false)
        .command('$0', {
          handler: () => {
            handlerRan = true;
          },
        })
        .forge(['--help']);
      // When --help is disabled, the handler should run and --help should not produce help text
      expect(handlerRan).toBe(true);
      expect(getOutput()).toBe('');
    });

    it('should support custom help callback with object context', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .option('foo', { type: 'string' })
        .help(({ renderDefaultHelp }) => {
          return `CUSTOM HELP\n${renderDefaultHelp()}`;
        })
        .forge(['--help']);
      const output = getOutput();
      expect(output).toContain('CUSTOM HELP');
      expect(output).toContain('Usage: test');
    });

    it('should pass parsed args to help callback', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .option('verbose', { type: 'boolean', alias: ['v'] })
        .help(({ args, renderDefaultHelp }) => {
          if (args.verbose) {
            return `VERBOSE MODE\n${renderDefaultHelp()}`;
          }
          return renderDefaultHelp();
        })
        .forge(['--verbose', '--help']);
      const output = getOutput();
      expect(output).toContain('VERBOSE MODE');
    });

    it('should inherit help callback from parent command', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .help(({ renderDefaultHelp }) => {
          return `INHERITED HELP\n${renderDefaultHelp()}`;
        })
        .command('sub', {
          builder: (argv) => argv.option('bar', { type: 'string' }),
          handler: () => {
            // No side effect needed.
          },
        })
        .forge(['sub', '--help']);
      const output = getOutput();
      expect(output).toContain('INHERITED HELP');
    });

    it('should allow subcommand to override parent help callback', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .help(() => 'PARENT HELP')
        .command('sub', {
          builder: (argv) =>
            argv
              .help(() => 'CHILD HELP')
              .option('bar', { type: 'string' }),
          handler: () => {
            // No side effect needed.
          },
        })
        .forge(['sub', '--help']);
      expect(getOutput()).toBe('CHILD HELP');
    });

    it('should hide --help from help text when disabled', async () => {
      const app = cli('test')
        .help(false)
        .option('foo', { type: 'string' });
      const helpText = (app as any).formatHelp();
      expect(helpText).not.toContain('--help');
      expect(helpText).toContain('--version');
      expect(helpText).toContain('--foo');
    });

    it('should re-enable --help after .help(false) when callback is provided', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .help(false)
        .help(({ renderDefaultHelp }) => `RE-ENABLED\n${renderDefaultHelp()}`)
        .forge(['--help']);
      expect(getOutput()).toContain('RE-ENABLED');
      expect(getOutput()).toContain('--help');
    });

    it('should disable help on a subcommand while keeping it on root', async () => {
      const { getOutput } = mockConsoleLog();
      let handlerRan = false;
      await cli('test')
        .command('secret', {
          builder: (argv) =>
            argv
              .help(false)
              .option('key', { type: 'string' }),
          handler: () => {
            handlerRan = true;
          },
        })
        .forge(['secret', '--help']);
      // Help is disabled on the subcommand, so handler runs instead
      expect(handlerRan).toBe(true);
      expect(getOutput()).toBe('');
    });

    it('should inherit .help(false) from the root in subcommands', async () => {
      const { getOutput } = mockConsoleLog();
      let handlerRan = false;
      await cli('test')
        .help(false)
        .command('sub', {
          builder: (argv) => argv.option('key', { type: 'string' }),
          handler: () => {
            handlerRan = true;
          },
        })
        .forge(['sub', '--help']);
      expect(handlerRan).toBe(true);
      expect(getOutput()).toBe('');
    });

    it('should hide --help from subcommand help text when the root disables it', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .help(false)
        .command('sub', {
          builder: (argv) => argv.option('key', { type: 'string' }),
          handler: (args, { command }) => {
            command.printHelp();
          },
        })
        .forge(['sub']);
      const output = getOutput();
      expect(output).toContain('--key');
      expect(output).not.toContain('--help');
    });

    it('should let a subcommand re-enable help disabled by the root', async () => {
      const { getOutput } = mockConsoleLog();
      let handlerRan = false;
      await cli('test')
        .help(false)
        .command('sub', {
          builder: (argv) => argv.help().option('key', { type: 'string' }),
          handler: () => {
            handlerRan = true;
          },
        })
        .forge(['sub', '--help']);
      expect(handlerRan).toBe(false);
      expect(getOutput()).toContain('--key');
    });

    it('should hide disabled builtins from grouped option blocks', async () => {
      const { getOutput } = mockConsoleLog();
      const app = cli('test')
        .option('verbose', { type: 'boolean' })
        .group('Global', ['help', 'version', 'verbose'])
        .version(false);
      app.printHelp();
      expect(getOutput()).toContain('--help');
      expect(getOutput()).toContain('--verbose');
      expect(getOutput()).not.toContain('--version');
    });
  });

  describe('version customization', () => {
    it('should support disabling --version', async () => {
      const { getOutput } = mockConsoleLog();
      let handlerRan = false;
      await cli('test')
        .version(false)
        .command('$0', {
          handler: () => {
            handlerRan = true;
          },
        })
        .forge(['--version']);
      expect(handlerRan).toBe(true);
      expect(getOutput()).toBe('');
    });

    it('should inherit .version(false) from the root in subcommands', async () => {
      const { getOutput } = mockConsoleLog();
      let handlerRan = false;
      await cli('test')
        .version(false)
        .command('sub', {
          handler: () => {
            handlerRan = true;
          },
        })
        .forge(['sub', '--version']);
      expect(handlerRan).toBe(true);
      expect(getOutput()).toBe('');
    });

    it('should let a subcommand re-enable version disabled by the root', async () => {
      const { getOutput } = mockConsoleLog();
      let handlerRan = false;
      await cli('test')
        .version(false)
        .command('sub', {
          builder: (argv) => argv.version('2.0.0'),
          handler: () => {
            handlerRan = true;
          },
        })
        .forge(['sub', '--version']);
      expect(handlerRan).toBe(false);
      expect(getOutput()).toBe('2.0.0');
    });

    it('should support custom version callback with object context', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .version(({ renderDefaultVersion }) => {
          return `custom-app v${renderDefaultVersion()}`;
        })
        .forge(['--version']);
      const output = getOutput();
      expect(output).toContain('custom-app v');
    });

    it('should still support version string override', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test').version('1.2.3').forge(['--version']);
      expect(getOutput()).toBe('1.2.3');
    });

    it('should use a subcommand version string override', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .version('1.0.0')
        .command('plugin', {
          builder: (argv) => argv.version('2.0.0'),
          handler: () => {
            // should not run
          },
        })
        .forge(['plugin', '--version']);
      expect(getOutput()).toBe('2.0.0');
    });

    it('should use a subcommand version callback with the resolved cli', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .version('1.0.0')
        .command('plugin', {
          builder: (argv) =>
            argv.version(
              ({ cli, renderDefaultVersion }) =>
                `${cli.name} ${renderDefaultVersion()}`
            ),
          handler: () => {
            // should not run
          },
        })
        .forge(['plugin', '--version']);
      expect(getOutput()).toBe('plugin 1.0.0');
    });

    it('should inherit the parent version callback in subcommands', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .version(() => 'root-version')
        .command('plugin', {
          builder: (argv) => argv,
          handler: () => {
            // should not run
          },
        })
        .forge(['plugin', '--version']);
      expect(getOutput()).toBe('root-version');
    });
  });

  describe('customization on prebuilt and cloned commands', () => {
    it('should keep a help callback set on a prebuilt $0 command', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .command(
          cli('$0', {
            handler: () => {
              // should not run
            },
          }).help(() => 'CUSTOM $0 HELP')
        )
        .forge(['--help']);
      expect(getOutput()).toBe('CUSTOM $0 HELP');
    });

    it('should keep .help(false) set on a prebuilt $0 command', async () => {
      const { getOutput } = mockConsoleLog();
      let handlerRan = false;
      await cli('test')
        .command(
          cli('$0', {
            handler: () => {
              handlerRan = true;
            },
          }).help(false)
        )
        .forge(['--help']);
      expect(handlerRan).toBe(true);
      expect(getOutput()).toBe('');
    });

    it('should keep version settings set on a prebuilt $0 command', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .command(
          cli('$0', {
            handler: () => {
              // should not run
            },
          })
            .version('9.9.9')
            .version(({ renderDefaultVersion }) => `v${renderDefaultVersion()}`)
        )
        .forge(['--version']);
      expect(getOutput()).toBe('v9.9.9');
    });

    it('should keep a catch handler set on a prebuilt $0 command', async () => {
      let caught: unknown;
      await cli('test')
        .command(
          cli('$0', {
            handler: () => {
              throw new Error('boom');
            },
          }).catch((error) => {
            caught = error;
          })
        )
        .forge([]);
      expect((caught as Error).message).toBe('boom');
    });

    it('should not clear root settings when a prebuilt $0 command sets none', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .help(() => 'ROOT HELP')
        .command(
          cli('$0', {
            handler: () => {
              // should not run
            },
          })
        )
        .forge(['--help']);
      expect(getOutput()).toBe('ROOT HELP');
    });

    it('should keep inherited help settings on a cloned child (interactive shell help)', () => {
      const child = cli('sub', {
        handler: () => {
          // unused
        },
      });
      cli('test')
        .version(false)
        .help(({ renderDefaultHelp }) => `ROOT HELP\n${renderDefaultHelp()}`)
        .command(child);

      // The interactive shell's `help` command renders `clone().printHelp()`.
      const output = (child as unknown as InternalCLI).clone().formatHelp();
      expect(output).toContain('ROOT HELP');
      expect(output).toContain('Usage:');
      expect(output).not.toContain('--version');
    });
  });

  describe('per-option formatHelpText', () => {
    it('should use custom formatHelpText for an option', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .option('foo', {
          type: 'string',
          description: 'A foo option',
          formatHelpText: (_option, defaultText) => {
            return `${defaultText} [CUSTOM]`;
          },
        })
        .forge(['--help']);
      const output = getOutput();
      expect(output).toContain('[CUSTOM]');
      expect(output).toContain('A foo option');
    });

    it('should use formatHelpText on object properties, including nested ones', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .option('config', {
          type: 'object',
          properties: {
            host: {
              type: 'string',
              description: 'Host name',
              formatHelpText: (_option, defaultText) =>
                `${defaultText} [CUSTOM HOST]`,
            },
            db: {
              type: 'object',
              properties: {
                url: {
                  type: 'string',
                  formatHelpText: () => '    CUSTOM DB URL',
                },
              },
            },
          },
        })
        .forge(['--help']);
      const output = getOutput();
      expect(output).toContain('    --config.host - Host name [CUSTOM HOST]');
      expect(output).toContain('    CUSTOM DB URL');
      expect(output).not.toContain('--config.db.url');
    });
  });

  describe('help context options', () => {
    it('should provide options with renderHelpText in help callback', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .option('port', { type: 'number', description: 'Port number' })
        .option('host', { type: 'string', description: 'Hostname' })
        .help(({ options, renderDefaultHelp }) => {
          const optLines = options
            .filter((o) => o.key !== 'help' && o.key !== 'version')
            .map((o) => o.renderHelpText());
          return `Custom:\n${optLines.join('\n')}\n---\n${renderDefaultHelp()}`;
        })
        .forge(['--help']);
      const output = getOutput();
      expect(output).toContain('Custom:');
      expect(output).toContain('Port number');
      expect(output).toContain('Hostname');
      expect(output).toContain('---');
    });

    it('should include aliases in renderHelpText output', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .option('port', {
          type: 'number',
          alias: ['p'],
          description: 'Port number',
        })
        .help(({ options }) =>
          options
            .filter((o) => o.key === 'port')
            .map((o) => o.renderHelpText())
            .join('\n')
        )
        .forge(['--help']);
      expect(getOutput()).toBe('  --port, -p - Port number');
    });

    it('should respect per-option formatHelpText in renderHelpText', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .option('port', {
          type: 'number',
          description: 'Port',
          formatHelpText: (_opt, defaultText) => `${defaultText} [CUSTOM PORT]`,
        })
        .help(({ options }) => {
          return options.map((o) => o.renderHelpText()).join('\n');
        })
        .forge(['--help']);
      const output = getOutput();
      expect(output).toContain('[CUSTOM PORT]');
    });
  });

  describe('.catch() error handler', () => {
    it('should suppress error when handler returns normally', async () => {
      const { getOutput } = mockConsoleLog();
      let caughtError: unknown;
      // No try/catch — forge() should NOT throw since the handler suppresses.
      await cli('test')
        .option('name', { type: 'string', required: true })
        .catch((error) => {
          caughtError = error;
          console.log('CAUGHT');
        })
        .command('$0', {
          handler: () => {
            // should not run
          },
        })
        .forge([]);
      expect(caughtError).toBeDefined();
      expect(getOutput()).toBe('CAUGHT');
    });

    it('should propagate error when handler rethrows', async () => {
      let threw = false;
      try {
        await cli('test')
          .option('name', { type: 'string', required: true })
          .catch((error) => {
            throw error;
          })
          .command('$0', {
            handler: () => {
              // should not run
            },
          })
          .forge([]);
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    });

    it('should propagate error when an async handler rethrows', async () => {
      let threw = false;
      try {
        await cli('test')
          .option('name', { type: 'string', required: true })
          .catch(async (error) => {
            await Promise.resolve();
            throw error;
          })
          .command('$0', {
            handler: () => {
              // should not run
            },
          })
          .forge([]);
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    });

    it('should bypass handlers added with .errorHandler()', async () => {
      let errorHandlerRan = false;
      let catchRan = false;
      await cli('test')
        .option('name', { type: 'string', required: true })
        .errorHandler(() => {
          errorHandlerRan = true;
        })
        .catch(() => {
          catchRan = true;
        })
        .command('$0', {
          handler: () => {
            // should not run
          },
        })
        .forge([]);
      expect(catchRan).toBe(true);
      expect(errorHandlerRan).toBe(false);
    });

    it('should route command handler errors to the catch handler', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let caught: unknown;
      await cli('test')
        .catch((error) => {
          caught = error;
        })
        .command('$0', {
          handler: () => {
            throw new Error('boom');
          },
        })
        .forge([]);
      expect((caught as Error).message).toBe('boom');
      expect(errorSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
      errorSpy.mockRestore();
    });

    it('should propagate async handler errors when the catch handler rethrows', async () => {
      await expect(
        cli('test')
          .catch((error) => {
            throw error;
          })
          .command('$0', {
            handler: async () => {
              throw new Error('async boom');
            },
          })
          .forge([])
      ).rejects.toThrow('async boom');
    });

    it('should use the catch handler registered on the resolved subcommand', async () => {
      let rootCaught = false;
      let childCaught: unknown;
      await cli('test')
        .catch(() => {
          rootCaught = true;
        })
        .command('sub', {
          builder: (argv) =>
            argv
              .option('key', { type: 'string', required: true })
              .catch((error) => {
                childCaught = error;
              }),
          handler: () => {
            // should not run
          },
        })
        .forge(['sub']);
      expect(childCaught).toBeInstanceOf(ValidationFailedError);
      expect(rootCaught).toBe(false);
    });

    it('should fall back to an ancestor catch handler for subcommands', async () => {
      let rootCaught: unknown;
      await cli('test')
        .catch((error) => {
          rootCaught = error;
        })
        .command('sub', {
          builder: (argv) => argv.option('key', { type: 'string', required: true }),
          handler: () => {
            // should not run
          },
        })
        .forge(['sub']);
      expect(rootCaught).toBeInstanceOf(ValidationFailedError);
    });

    it('should resolve with the final parse when a handler error is suppressed', async () => {
      let handlerArgs: unknown;
      const result = await cli('test')
        .init((app) => {
          app.option('late', { type: 'string', default: 'value' });
        })
        .catch(() => {
          // suppress
        })
        .command('$0', {
          handler: (args) => {
            handlerArgs = args;
            throw new Error('boom');
          },
        })
        .forge([]);
      expect(handlerArgs).toMatchObject({ late: 'value' });
      expect(result).toMatchObject({ late: 'value' });
    });

    it('should resolve with the partial parse when a validation error is suppressed', async () => {
      const result = await cli('test')
        .option('name', { type: 'string', required: true })
        .init((app) => {
          app.option('late', { type: 'string' });
        })
        .catch(() => {
          // suppress
        })
        .command('$0', {
          handler: () => {
            // should not run
          },
        })
        .forge(['--late', 'explicit']);
      expect(result).toMatchObject({ late: 'explicit' });
      expect(result).not.toHaveProperty('name');
    });

    it('should provide renderDefaultHelp in catch context', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .option('name', { type: 'string', required: true })
        .catch((_error, { renderDefaultHelp }) => {
          console.log(`Error! ${renderDefaultHelp().split('\n')[0]}`);
        })
        .command('$0', {
          handler: () => {
            // should not run
          },
        })
        .forge([]);
      expect(getOutput()).toContain('Error! Usage: test');
    });

    it('should resolve forge() with the args parsed so far when suppressed', async () => {
      mockConsoleLog();
      const result = await cli('test')
        .option('name', { type: 'string', required: true })
        .option('count', { type: 'number' })
        .catch(() => {
          // suppress
        })
        .command('$0', {
          handler: () => {
            // should not run
          },
        })
        .forge(['--count', '3']);
      expect(result).toBeDefined();
      expect(result.count).toBe(3);
    });

    it('should hide disabled builtins in catch renderDefaultHelp', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('test')
        .version(false)
        .option('name', { type: 'string', required: true })
        .catch((_error, { renderDefaultHelp }) => {
          console.log(renderDefaultHelp());
        })
        .command('$0', {
          handler: () => {
            // should not run
          },
        })
        .forge([]);
      expect(getOutput()).toContain('--help');
      expect(getOutput()).not.toContain('--version');
    });
  });

  describe('parent values given after a subcommand', () => {
    it('replaces an array default instead of appending to it', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .option('tags', { type: 'array', items: 'string', default: ['d'] })
        .command('sub', {
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['sub', '--tags', 'a', '--tags', 'b']);
      expect(handlerArgs).toEqual({ tags: ['a', 'b'], unmatched: [] });
    });

    it('reads an array inside an object once at each depth', async () => {
      const results: Record<string, unknown>[] = [];
      const app = () =>
        cli('app')
          .option('obj', {
            type: 'object',
            properties: { tags: { type: 'array', items: 'string' } },
          })
          .command('sub', {
            builder: (sub) =>
              sub.command('deep', {
                handler: (args) => {
                  results.push(args);
                },
              }),
            handler: (args) => {
              results.push(args);
            },
          });
      await app().forge(['sub', '--obj.tags', 'x']);
      await app().forge(['sub', 'deep', '--obj.tags', 'x']);
      expect(results).toEqual([
        { obj: { tags: ['x'] }, unmatched: [] },
        { obj: { tags: ['x'] }, unmatched: [] },
      ]);
    });

    it('keeps a parent middleware change to an object property', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .option('obj', {
          type: 'object',
          properties: { name: { type: 'string' } },
        })
        .middleware((args) => {
          if (args.obj?.name) {
            args.obj.name = args.obj.name.toUpperCase();
          }
        })
        .command('sub', {
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['sub', '--obj.name', 'x']);
      expect(handlerArgs).toEqual({ obj: { name: 'X' }, unmatched: [] });
    });

    it('passes a self-referencing middleware value to a subcommand', async () => {
      let handlerArgs: Record<string, any> = {};
      await cli('app')
        .middleware(() => {
          const ctx: Record<string, unknown> = { name: 'c' };
          ctx['self'] = ctx;
          return { ctx };
        })
        .command('sub', {
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['sub']);
      expect(handlerArgs['ctx'].self).toBe(handlerArgs['ctx']);
    });

    it('skips a default factory when the value follows the subcommand', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .option('token', {
          type: 'string',
          default: {
            factory: () => {
              throw new Error('missing config');
            },
            description: 'from config',
          },
        })
        .command('sub', {
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['sub', '--token', 'provided']);
      expect(handlerArgs).toEqual({ token: 'provided', unmatched: [] });
    });

    it('replaces an object default instead of merging into it', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .option('obj', {
          type: 'object',
          properties: { a: { type: 'string' }, b: { type: 'string' } },
          default: { a: 'da' },
        })
        .command('sub', {
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['sub', '--obj.b', 'x']);
      expect(handlerArgs).toEqual({ obj: { b: 'x' }, unmatched: [] });
    });

    it('keeps a value after the subcommand that equals the default', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .option('name', { type: 'string', default: 'def' })
        .option('flag', { type: 'boolean', default: false })
        .command('sub', {
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['--name', 'x', '--flag', 'sub', '--name', 'def', '--no-flag']);
      expect(handlerArgs).toEqual({
        name: 'def',
        flag: false,
        unmatched: [],
      });
    });

    it('joins array values given before and after the subcommand', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .option('tags', { type: 'array', items: 'string', default: ['d'] })
        .option('other', { type: 'string' })
        .command('sub', {
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['--tags', 'x', '--other', '1', 'sub', '--tags', 'd']);
      expect(handlerArgs).toEqual({
        tags: ['x', 'd'],
        other: '1',
        unmatched: [],
      });
    });

    it('keeps a middleware change to a root positional', async () => {
      const results: unknown[] = [];
      const app = () =>
        cli('app')
          .positional('target', { type: 'string', default: 'pd' })
          .middleware((args) => ({ ...args, target: `MW-${args.target}` }))
          .command('sub', {
            handler: (args) => {
              results.push(args.target);
            },
          });
      await app().forge(['sub']);
      await app().forge(['sub', 'foo']);
      expect(results).toEqual(['MW-pd', 'MW-foo']);
    });

    it('keeps an in-place middleware change to a root array positional', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .positional('files', { type: 'array', items: 'string' })
        .middleware((args) => {
          args.files?.push('MW');
        })
        .command('sub', {
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['sub', 'x', 'y']);
      expect(handlerArgs).toEqual({ files: ['x', 'y', 'MW'], unmatched: [] });
    });

    it('does not fill a root positional with a nested command name', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .positional('target', { type: 'string' })
        .command('one', {
          builder: (cmd) =>
            cmd.command('two', {
              handler: (args) => {
                handlerArgs = args;
              },
            }),
          handler: () => {
            // Not invoked.
          },
        })
        .forge(['one', 'two']);
      expect(handlerArgs).toEqual({ unmatched: [] });
    });

    it('fills a defaulted root positional before the subcommand positional', async () => {
      let handlerArgs: Record<string, unknown> = {};
      let rootSaw: unknown;
      await cli('app')
        .positional('target', { type: 'string', default: 'def' })
        .init((_, args) => {
          rootSaw = args.target;
        })
        .command('sub', {
          builder: (cmd) => cmd.positional('p', { type: 'string' }),
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['sub', 'a', 'b']);
      expect(handlerArgs).toEqual({ target: 'a', p: 'b', unmatched: [] });
      expect(rootSaw).toBe('a');
    });

    it('does not reuse a root positional for a command registered in an init hook', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .positional('target', { type: 'string' })
        .init((app) => {
          app.command('dyn', {
            builder: (cmd) => cmd.positional('p', { type: 'string' }),
            handler: (args) => {
              handlerArgs = args;
            },
          });
        })
        .forge(['t', 'dyn', 'q']);
      expect(handlerArgs).toEqual({ target: 't', p: 'q', unmatched: [] });
    });

    it('names the group of an unknown short flag given before the subcommand', async () => {
      const mock = mockConsoleLog();
      try {
        await cli('app')
          .strict()
          .option('v', { type: 'boolean' })
          .command('sub', {
            handler: () => {
              // noop
            },
          })
          .forge(['-vz', 'sub']);
      } catch {
        // Expected to throw
      }
      expect(mock.getOutput()).toContain('Unknown argument: -z (in -vz)');
      mock.restore();
    });
  });

  describe('inherited options', () => {
    function parentCli() {
      return cli('app')
        .option('verbose', { type: 'boolean' })
        .option('logFile', { type: 'string' })
        .option('dryRun', { type: 'boolean' });
    }

    it('inherits only the options listed in `inherits`', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await parentCli()
        .command('serve', {
          inherits: ['verbose'],
          builder: (cmd) => cmd.option('port', { type: 'number' }),
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['--logFile', 'a.log', '--verbose', 'serve', '--port', '1']);
      expect(handlerArgs).toEqual({ verbose: true, port: 1, unmatched: [] });
    });

    it('inherits everything except the options listed in `excludes`', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await parentCli()
        .command('serve', {
          excludes: ['logFile'],
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['--logFile', 'a.log', '--dryRun', 'serve']);
      expect(handlerArgs).toEqual({ dryRun: true, unmatched: [] });
    });

    it('treats an excluded option given after the subcommand as unknown', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await parentCli()
        .command('serve', {
          excludes: ['logFile'],
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['serve', '--logFile', 'a.log']);
      expect(handlerArgs).toEqual({ unmatched: ['--logFile', 'a.log'] });
    });

    it('treats an excluded option with no value after the subcommand as unknown', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await parentCli()
        .command('serve', {
          excludes: ['logFile'],
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['serve', '--logFile']);
      expect(handlerArgs).toEqual({ unmatched: ['--logFile'] });
    });

    it('parses an option the subcommand redefines with its own definition', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .option('mode', { type: 'string' })
        .command('run', {
          inherits: false,
          builder: (cmd) => cmd.option('mode', { type: 'boolean' }),
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['run', '--mode']);
      expect(handlerArgs).toEqual({ mode: true, unmatched: [] });
    });

    it('keeps the value of a short-flag group that names an excluded option', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .option('x', { type: 'boolean' })
        .option('a', { type: 'string' })
        .command('run', {
          excludes: ['x'],
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['run', '-xa', 'value']);
      expect(handlerArgs).toEqual({ a: 'value', unmatched: ['-x'] });
    });

    it('filters inheritance for a command registered directly as $0', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .option('token', { type: 'string', default: 'secret' })
        .command('$0', {
          inherits: false,
          builder: (cmd) => cmd.option('port', { type: 'number' }),
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['--port', '1']);
      expect(handlerArgs).toEqual({ port: 1, unmatched: [] });
    });

    it('prefers an inherited option given after the subcommand over its default', async () => {
      let port: unknown;
      await cli('app')
        .option('port', { type: 'number', default: 80 })
        .command('serve', {
          inherits: ['port'],
          handler: (args) => {
            port = args.port;
          },
        })
        .forge(['serve', '--port', '3000']);
      expect(port).toBe(3000);
    });

    it('lets parent middleware see inherited options given after the subcommand', async () => {
      let seen: unknown;
      await parentCli()
        .middleware((args) => {
          seen = args.verbose;
        })
        .command('serve', {
          inherits: ['verbose'],
          handler: () => {
            // Not needed.
          },
        })
        .forge(['serve', '--verbose']);
      expect(seen).toBe(true);
    });

    it('treats an option excluded by a nested subcommand as unknown', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await parentCli()
        .command('group', {
          builder: (cmd) =>
            cmd.command('run', {
              inherits: false,
              handler: (args) => {
                handlerArgs = args;
              },
            }),
        })
        .forge(['group', 'run', '--logFile', 'a.log']);
      expect(handlerArgs).toEqual({ unmatched: ['--logFile', 'a.log'] });
    });

    it('treats an option excluded by a command registered in an init hook as unknown', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await parentCli()
        .init((app) => {
          app.command('run', {
            inherits: false,
            handler: (args) => {
              handlerArgs = args;
            },
          });
        })
        .forge(['run', '--logFile', 'a.log']);
      expect(handlerArgs).toEqual({ unmatched: ['--logFile', 'a.log'] });
    });

    it('filters inheritance for a command run as the $0 default', async () => {
      const keys: string[][] = [];
      const app = () =>
        cli('app')
          .option('token', { type: 'string', required: true })
          .command('serve', {
            inherits: false,
            alias: ['$0'],
            handler: (args) => {
              keys.push(Object.keys(args));
            },
          });
      await app().forge([]);
      await app().forge(['--token', 'secret']);
      expect(keys).toEqual([['unmatched'], ['unmatched']]);
    });

    it('drops keys added by parent middleware when invoked through the SDK', async () => {
      const app = cli('app')
        .middleware((args) => ({ ...args, timestamp: 1 }))
        .command('run', {
          inherits: false,
          handler: (args) => ({ keys: Object.keys(args) }),
        });
      expect((await app.sdk().run({})).keys).toEqual(['unmatched']);
    });

    it('keeps a parent positional the subcommand excludes from taking its values', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .positional('file', { type: 'string' })
        .command('serve', {
          inherits: false,
          builder: (cmd) => cmd.positional('target', { type: 'string' }),
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['serve', 'tgt']);
      expect(handlerArgs).toEqual({ target: 'tgt', unmatched: [] });
    });

    it('keeps an excluded parent positional from taking values of the $0 default', async () => {
      const results: Record<string, unknown>[] = [];
      const app = () =>
        cli('app')
          .positional('file', { type: 'string' })
          .command('serve', {
            inherits: false,
            alias: ['$0'],
            builder: (cmd) => cmd.positional('target', { type: 'string' }),
            handler: (args) => {
              results.push(args);
            },
          })
          .command('other', {
            handler: (args) => {
              results.push(args);
            },
          });
      await app().forge(['tgt']);
      await app().forge(['x', 'other']);
      expect(results).toEqual([
        { target: 'tgt', unmatched: [] },
        { file: 'x', unmatched: [] },
      ]);
    });

    it('finds a command registered in an init hook when a filtering command is the $0 default', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await parentCli()
        .init((app) => {
          app.command('dyn', {
            builder: (cmd) => cmd.positional('name', { type: 'string' }),
            handler: (args) => {
              handlerArgs = args;
            },
          });
        })
        .command('serve', {
          inherits: false,
          alias: ['$0'],
          builder: (cmd) => cmd.option('port', { type: 'number', default: 1 }),
          handler: () => {
            // Not invoked.
          },
        })
        .forge(['dyn', '--verbose', 'n']);
      expect(handlerArgs).toEqual({ verbose: true, name: 'n', unmatched: [] });
    });

    it('fills an inherited parent positional before the subcommand positional', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .positional('file', { type: 'string' })
        .command('serve', {
          inherits: ['file'],
          builder: (cmd) => cmd.positional('target', { type: 'string' }),
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['serve', 'a', 'b']);
      expect(handlerArgs).toEqual({ file: 'a', target: 'b', unmatched: [] });
    });

    it('does not enforce a required parent option the subcommand does not inherit', async () => {
      let ran = false;
      await cli('app')
        .option('token', { type: 'string', required: true })
        .command('serve', {
          inherits: false,
          handler: () => {
            ran = true;
          },
        })
        .forge(['serve']);
      expect(ran).toBe(true);
    });

    it('lets nested subcommands inherit from the filtered set', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await parentCli()
        .command('serve', {
          excludes: ['logFile'],
          builder: (cmd) =>
            cmd.command('dev', {
              inherits: ['verbose'],
              handler: (args) => {
                handlerArgs = args;
              },
            }),
        })
        .forge(['--verbose', '--dryRun', 'serve', 'dev']);
      expect(handlerArgs).toEqual({ verbose: true, unmatched: [] });
    });

    it('leaves the parent parser untouched', async () => {
      const app = parentCli().command('serve', {
        inherits: false,
        handler: () => {
          // No side effect needed.
        },
      });
      await app.forge(['serve']);
      expect(
        Object.keys(
          (app as unknown as InternalCLI).getParser().configuredOptions
        )
      ).toEqual(['help', 'version', 'verbose', 'logFile', 'dryRun']);
    });

    it('leaves the root parser untouched after running a filtering $0 default', async () => {
      const results: Record<string, unknown>[] = [];
      const app = parentCli()
        .command('serve', {
          handler: (args) => {
            results.push({ serve: args });
          },
        })
        .command('def', {
          alias: ['$0'],
          excludes: ['verbose'],
          handler: (args) => {
            results.push({ def: args });
          },
        });
      await app.forge(['--logFile', 'a']);
      await app.forge(['--verbose', 'serve']);
      expect(results).toEqual([
        { def: { logFile: 'a', unmatched: [] } },
        { serve: { verbose: true, unmatched: [] } },
      ]);
      expect(
        Object.keys(
          (app as unknown as InternalCLI).getParser().configuredOptions
        )
      ).toEqual(['help', 'version', 'verbose', 'logFile', 'dryRun']);
    });

    it('shows only inherited options in subcommand help', async () => {
      const { getOutput } = mockConsoleLog();
      await parentCli()
        .group('Logging', ['logFile', 'verbose'])
        .command('serve', {
          inherits: false,
          builder: (cmd) =>
            cmd.option('port', { type: 'number', group: 'Server' }),
          handler: () => {
            // Not invoked.
          },
        })
        .forge(['serve', '--help']);
      expect(getOutput()).toMatchInlineSnapshot(`
        "Usage: app serve

        Options:
          --help, -h - Show help for the current command  
          --version  - Show the version number for the CLI

        Server:
          --port"
      `);
    });

    it('runs the builder of a `$0` default registered below the root', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .command('group', {
          builder: (group) =>
            group.command('run', {
              alias: ['$0'],
              builder: (run) => run.positional('file', { type: 'string' }),
              handler: (args) => {
                handlerArgs = args;
              },
            }),
        })
        .forge(['group', 'f.txt']);
      expect(handlerArgs).toEqual({ file: 'f.txt', unmatched: [] });
    });

    it('filters for a `$0` default registered below the root', async () => {
      const results: Record<string, unknown>[] = [];
      const record = (args: Record<string, unknown>) => {
        results.push(args);
      };
      await cli('app')
        .option('token', { type: 'string', default: 'secret' })
        .command('group', {
          builder: (group) =>
            group.command('$0', { inherits: false, handler: record }),
        })
        .forge(['group']);
      await cli('app')
        .option('token', { type: 'string', default: 'secret' })
        .command('group', {
          builder: (group) =>
            group.command('run', {
              alias: ['$0'],
              inherits: false,
              handler: record,
            }),
        })
        .forge(['group']);
      expect(results).toEqual([{ unmatched: [] }, { unmatched: [] }]);
    });

    it('gives root middleware its values before a filtering default runs', async () => {
      const seen: unknown[] = [];
      let handlerArgs: Record<string, unknown> = {};
      await cli('app')
        .option('token', { type: 'string', default: 'secret' })
        .middleware((args) => {
          seen.push(args.token);
        })
        .command('run', {
          alias: ['$0'],
          inherits: false,
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge([]);
      expect(seen).toEqual(['secret']);
      expect(handlerArgs).toEqual({ unmatched: [] });
    });

    it('gives the tokens after a command to it when a child flag comes first', async () => {
      const results: Record<string, unknown>[] = [];
      const app = (inherits?: false) =>
        cli('app')
          .option('secret', { type: 'string' })
          .command('run', {
            inherits,
            builder: (run) => run.option('port', { type: 'number' }),
            handler: (args) => {
              results.push(args);
            },
          });
      await app(false).forge(['--port', '80', 'run', '--secret', 'x']);
      await app().forge(['--port', '80', 'run', '--secret', 'x']);
      expect(results).toEqual([
        { port: 80, unmatched: ['--secret', 'x'] },
        { port: 80, secret: 'x', unmatched: [] },
      ]);
    });

    it('gives a help callback the options of a filtered command', async () => {
      const { getOutput } = mockConsoleLog();
      await cli('app')
        .option('secret', { type: 'string' })
        .help(({ options }) => options.map((option) => option.key).join(','))
        .command('run', {
          inherits: false,
          builder: (run) => run.option('port', { type: 'number' }),
          handler: () => {
            // Not invoked.
          },
        })
        .forge(['run', '--help']);
      expect(getOutput()).toBe('help,version,port');
    });

    it('filters a command given as a config object', async () => {
      let handlerArgs: Record<string, unknown> = {};
      await parentCli()
        .command({
          name: 'serve',
          inherits: ['verbose'],
          handler: (args) => {
            handlerArgs = args;
          },
        })
        .forge(['serve', '--verbose', '--dry-run']);
      expect(handlerArgs).toEqual({
        verbose: true,
        unmatched: ['--dry-run'],
      });
    });

    it('rejects `inherits` and `excludes` on the same command', () => {
      expect(() =>
        parentCli().command('serve', {
          inherits: ['verbose'],
          excludes: ['logFile'],
          handler: () => {
            // Not invoked.
          },
        } as never)
      ).toThrowErrorMatchingInlineSnapshot(
        `[Error: Command 'serve' sets both \`inherits\` and \`excludes\`. Use one or the other.]`
      );
    });
  });

  describe('updateConfig', () => {
    let originalEnv: ReturnType<typeof getEnvironmentProvider>;
    let originalFs: ReturnType<typeof getFileSystemProvider>;
    let fs: MemoryFileSystemProvider;

    beforeEach(() => {
      originalEnv = getEnvironmentProvider();
      originalFs = getFileSystemProvider();
      fs = new MemoryFileSystemProvider();
      setEnvironmentProvider(
        new MemoryEnvironmentProvider({ cwd: '/root' })
      );
      setFileSystemProvider(fs);
    });

    afterEach(() => {
      setEnvironmentProvider(originalEnv);
      setFileSystemProvider(originalFs);
    });

    // These tests exercise the `getCommandContext(app).updateConfig()` flow
    // the way real users call it: from inside a command handler, after
    // `forge()` has run the root builder (which is where config providers
    // get registered).

    it('updates an existing config file resolved from cwd', async () => {
      fs.writeFileSync(
        '/root/app.config.json',
        JSON.stringify({ theme: 'light', lang: 'en' })
      );
      const app = cli('app', {
        builder: (args) =>
          args
            .option('theme', { type: 'string' })
            .option('lang', { type: 'string' })
            .config(ConfigurationFiles.JsonFileConfigLoader, {
              filename: 'app.config.json',
            }),
        handler: async () => {
          await getCommandContext(app).updateConfig({ theme: 'dark', lang: 'fr' });
        },
      });

      await app.forge([]);

      const written = JSON.parse(fs.readFileSync('/root/app.config.json'));
      expect(written).toEqual({ theme: 'dark', lang: 'fr' });
    });

    it('writes to the default path when no config file exists on disk', async () => {
      const app = cli('app', {
        builder: (args) =>
          args
            .option('theme', { type: 'string' })
            .option('lang', { type: 'string' })
            .config(ConfigurationFiles.JsonFileConfigLoader, {
              filename: 'app.config.json',
              default: '/root/app.config.json',
            }),
        handler: async () => {
          await getCommandContext(app).updateConfig({ theme: 'dark', lang: 'fr' });
        },
      });

      await app.forge([]);

      expect(fs.existsSync('/root/app.config.json')).toBe(true);
      expect(JSON.parse(fs.readFileSync('/root/app.config.json'))).toEqual({
        theme: 'dark',
        lang: 'fr',
      });
    });

    it('writes to a config file that a narrowed subcommand registered', async () => {
      fs.writeFileSync('/root/sub.json', JSON.stringify({ theme: 'light' }));
      let seen: string | undefined;
      const app = cli('app')
        .option('verbose', { type: 'boolean' })
        .command('sub', {
          inherits: false,
          builder: (cmd) =>
            cmd
              .option('theme', { type: 'string' })
              .config(ConfigurationFiles.JsonFileConfigLoader, {
                filename: 'sub.json',
              }),
          handler: async (args) => {
            seen = args.theme;
            await getCommandContext<
              CLI<{ unmatched: string[]; theme?: string }>
            >().updateConfig({ theme: 'dark' });
          },
        });

      await app.forge(['sub']);

      expect(seen).toBe('light');
      expect(JSON.parse(fs.readFileSync('/root/sub.json'))).toEqual({
        theme: 'dark',
      });
    });

    it('supports `default` as a lazy function', async () => {
      let invocations = 0;
      const app = cli('app', {
        builder: (args) =>
          args
            .option('theme', { type: 'string' })
            .config(ConfigurationFiles.JsonFileConfigLoader, {
              filename: 'app.config.json',
              default: () => {
                invocations++;
                return '/home/user/.config/app/config.json';
              },
            }),
        handler: async () => {
          await getCommandContext(app).updateConfig({ theme: 'dark' });
        },
      });

      await app.forge([]);

      expect(invocations).toBe(1);
      expect(
        fs.existsSync('/home/user/.config/app/config.json')
      ).toBe(true);
    });

    it('falls back to default on first write, then writes back to the resolved file on subsequent updates', async () => {
      // Two updateConfig calls from the same handler. The first creates the
      // file at the `default` path; the second should go to the freshly
      // resolved path rather than re-using targetPath, and must merge with
      // the existing file contents instead of overwriting them.
      const app = cli('app', {
        builder: (args) =>
          args
            .option('theme', { type: 'string' })
            .option('lang', { type: 'string' })
            .config(ConfigurationFiles.JsonFileConfigLoader, {
              filename: 'app.config.json',
              default: '/root/app.config.json',
            }),
        handler: async () => {
          await getCommandContext(app).updateConfig({ theme: 'dark', lang: 'fr' });
          await getCommandContext(app).updateConfig({ theme: 'system' });
        },
      });

      await app.forge([]);

      expect(JSON.parse(fs.readFileSync('/root/app.config.json'))).toEqual({
        theme: 'system',
        lang: 'fr',
      });
    });

    it('supports updater functions with proxy tracking on a fresh default path', async () => {
      const app = cli('app', {
        builder: (args) =>
          args
            .option('count', { type: 'number', default: 0 })
            .config(ConfigurationFiles.JsonFileConfigLoader, {
              filename: 'app.config.json',
              default: '/root/app.config.json',
            }),
        handler: async () => {
          await getCommandContext(app).updateConfig((config) => {
            const prev = (config as { count?: number }).count ?? 0;
            config.count = prev + 5;
          });
        },
      });

      await app.forge([]);

      expect(JSON.parse(fs.readFileSync('/root/app.config.json'))).toEqual({
        count: 5,
      });
    });

    it('errors clearly when no provider resolves and no default is configured', async () => {
      // `runCommand` catches handler errors and logs via console.error to
      // surface them nicely to end users, so we capture the rejection from
      // inside the handler instead of asserting on `forge()`'s return.
      let captured: unknown;
      const app = cli('app', {
        builder: (args) =>
          args
            .option('theme', { type: 'string' })
            .config(ConfigurationFiles.JsonFileConfigLoader, {
              filename: 'app.config.json',
            }),
        handler: async () => {
          try {
            await getCommandContext(app).updateConfig({ theme: 'dark' });
          } catch (e) {
            captured = e;
          }
        },
      });

      await app.forge([]);

      expect(captured).toBeInstanceOf(Error);
      expect((captured as Error).message).toMatch(/no provider resolved/);
    });
  });
});

describe('conflicts and implies with boolean options', () => {
  afterEach(() => {
    process.exitCode = undefined;
    console.log = ORIGINAL_CONSOLE_LOG;
  });

  const run = async (
    argv: string[],
    configure: (app: ReturnType<typeof makeApp>) => ReturnType<typeof makeApp>,
    aDefault?: boolean
  ) => {
    let handlerArgs: any;
    const app = configure(makeApp(aDefault, (args) => (handlerArgs = args)));
    try {
      await app.forge(argv);
    } catch (e: any) {
      return {
        errors: (e.errors ?? [e]).map((err: Error) => err.message),
        handlerArgs,
      };
    }
    return { errors: [] as string[], handlerArgs };
  };

  function makeApp(
    aDefault: boolean | undefined,
    handler: (args: any) => void
  ) {
    return cli('test', { handler })
      .option('a', {
        type: 'boolean',
        ...(aDefault === undefined ? {} : { default: aDefault }),
      })
      .option('b', { type: 'string' });
  }

  const conflicting = (app: ReturnType<typeof makeApp>) =>
    app.conflicts('a', 'b');
  const implying = (app: ReturnType<typeof makeApp>) => app.implies('b', 'a');

  it.each([
    [['--b', 'x'], undefined, []],
    [['--a', '--b', 'x'], undefined, ['Provided option a conflicts with b']],
    [['--no-a', '--b', 'x'], undefined, []],
    [['--a=false', '--b', 'x'], undefined, []],
    [['--b', 'x'], false, []],
    [['--a', '--b', 'x'], false, ['Provided option a conflicts with b']],
  ] as const)(
    'conflicts: %j with a default of %s',
    async (argv, aDefault, expected) => {
      const { errors, handlerArgs } = await run(
        [...argv],
        conflicting,
        aDefault
      );
      for (const message of expected) {
        expect(errors).toContain(message);
      }
      if (expected.length === 0) {
        expect(errors).toEqual([]);
        expect(handlerArgs.b).toBe('x');
      }
    }
  );

  it.each([
    [['--b', 'x'], ['If b is set, a is required.']],
    [['--b', 'x', '--no-a'], ['If b is set, a is required.']],
    [['--b', 'x', '--a=false'], ['If b is set, a is required.']],
    [['--b', 'x', '--a'], []],
  ] as const)('implies: %j', async (argv, expected) => {
    const { errors } = await run([...argv], implying);
    expect(errors).toEqual(expected);
  });
});

describe('config writes outside forge()', () => {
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

  it('lets CLI.updateConfig run without a running command', async () => {
    fs.files['/work/tool.json'] = JSON.stringify({ theme: 'light' });
    const app = cli('app')
      .option('theme', { type: 'string' })
      .config(ConfigurationFiles.getJsonFileConfigLoader('tool.json'));

    await app.updateConfig({ theme: 'dark' });

    expect(JSON.parse(fs.files['/work/tool.json'])).toEqual({ theme: 'dark' });
  });

  it('writes SDK context updates through providers from the command builder', async () => {
    const app = cli('app').command('init', {
      builder: (cmd) =>
        cmd
          .option('theme', { type: 'string' })
          .config(ConfigurationFiles.JsonFileConfigLoader, {
            filename: 'tool.json',
            default: '/home/user/tool.json',
          }),
      handler: async () => {
        await getCommandContext(app).updateConfig({ theme: 'dark' });
      },
    });

    await app.sdk().init([]);

    expect(JSON.parse(fs.files['/home/user/tool.json'])).toEqual({
      theme: 'dark',
    });
  });

  describe('SDK writes with a provider registered on the root', () => {
    beforeEach(() => {
      fs.files['/work/tool.json'] = JSON.stringify({ theme: 'light' });
    });

    it('writes through getCommandContext', async () => {
      const app = cli('app')
        .option('theme', { type: 'string' })
        .config(ConfigurationFiles.JsonFileConfigLoader, {
          filename: 'tool.json',
        })
        .command('set', {
          handler: async () => {
            await getCommandContext(app).updateConfig({ theme: 'dark' });
          },
        });

      await app.sdk().set([]);

      expect(JSON.parse(fs.files['/work/tool.json'])).toEqual({
        theme: 'dark',
      });
    });

    it('writes through CLI.updateConfig', async () => {
      const app = cli('app')
        .option('theme', { type: 'string' })
        .config(ConfigurationFiles.JsonFileConfigLoader, {
          filename: 'tool.json',
        })
        .command('set', {
          handler: async () => {
            await app.updateConfig({ theme: 'dark' });
          },
        });

      await app.sdk().set([]);

      expect(JSON.parse(fs.files['/work/tool.json'])).toEqual({
        theme: 'dark',
      });
    });
  });

  it('writes to the right file when forge() runs again from another directory', async () => {
    fs.files['/a/first.json'] = JSON.stringify({ theme: 'a' });
    fs.files['/b/second.json'] = JSON.stringify({ theme: 'b' });
    const seen: unknown[] = [];
    const app = cli('app', {
      builder: (x) =>
        x
          .option('theme', { type: 'string' })
          .config(ConfigurationFiles.JsonFileConfigLoader, {
            filename: 'first.json',
          })
          .config(ConfigurationFiles.JsonFileConfigLoader, {
            filename: 'second.json',
          }),
      handler: async (args) => {
        seen.push(args.theme);
        await getCommandContext(app).updateConfig({ theme: 'new' });
      },
    });

    setEnvironmentProvider(new MemoryEnvironmentProvider({ cwd: '/a' }));
    await app.forge([]);
    setEnvironmentProvider(new MemoryEnvironmentProvider({ cwd: '/b' }));
    await app.forge([]);

    expect(seen).toEqual(['a', 'b']);
    expect(JSON.parse(fs.files['/a/first.json'])).toEqual({ theme: 'new' });
    expect(JSON.parse(fs.files['/b/second.json'])).toEqual({ theme: 'new' });
  });

  it('writes through the receiver when another CLI is running', async () => {
    fs.files['/work/a.json'] = JSON.stringify({ theme: 'a' });
    fs.files['/work/b.json'] = JSON.stringify({ theme: 'b' });
    const b = cli('b')
      .option('theme', { type: 'string' })
      .config(ConfigurationFiles.JsonFileConfigLoader, { filename: 'b.json' });
    const a = cli('a', {
      builder: (x) =>
        x
          .option('theme', { type: 'string' })
          .config(ConfigurationFiles.JsonFileConfigLoader, {
            filename: 'a.json',
          }),
      handler: async () => {
        await b.updateConfig({ theme: 'dark' });
      },
    });

    await a.forge([]);

    expect(JSON.parse(fs.files['/work/a.json'])).toEqual({ theme: 'a' });
    expect(JSON.parse(fs.files['/work/b.json'])).toEqual({ theme: 'dark' });
  });
});

describe('config `default` location types', () => {
  const pathOnly: ConfigurationFiles.ConfigurationProvider<any, string> = {
    resolve: () => undefined,
    load: (path) => ({ theme: path.slice(1) }),
  };
  const urlOnly: ConfigurationFiles.ConfigurationProvider<any, URL> = {
    resolve: () => undefined,
    load: (url) => ({ theme: url.pathname }),
  };

  it('accepts a default that matches the provider location', () => {
    cli('app')
      .config(pathOnly, { default: '/home/tool.json' })
      .config(urlOnly, { default: new URL('file:///home/tool.json') })
      .config([pathOnly, pathOnly], { default: () => '/home/tool.json' });
  });

  it('infers a factory provider from the CLI args', () => {
    cli('app')
      .option('theme', { type: 'string', default: 'light' })
      .config(ConfigurationProviders.JsonFile('settings.json'), {
        default: () => '/home/settings.json',
      });
  });

  it('rejects a URL default for a path-only provider', () => {
    // @ts-expect-error The provider only loads string paths.
    cli('app').config(pathOnly, { default: new URL('file:///home/tool.json') });
  });

  it('rejects a path default for a URL-only provider', () => {
    // @ts-expect-error The provider only loads URLs.
    cli('app').config(urlOnly, { default: '/home/tool.json' });
  });
});
