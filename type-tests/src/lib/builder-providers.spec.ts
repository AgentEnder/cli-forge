/**
 * Providers registered inside a root `cli()` builder must be visible to
 * `getCommandContext(app)` and to the handler's `context.command`.
 *
 * Regression test for https://github.com/AgentEnder/cli-forge/issues/103
 */
import { describe, it, expect } from 'vitest';
import { createTestProgram } from './compiler.js';
import * as ts from 'typescript';

const PRELUDE = `
  import { cli } from 'cli-forge';
  import { getCommandContext } from 'cli-forge/context';

  class Logger {
    log(msg: string): void {}
  }
`;

function analyze(code: string) {
  const { program, typeChecker, sourceFile } = createTestProgram(
    PRELUDE + code
  );
  const diagnostics = ts
    .getPreEmitDiagnostics(program, sourceFile)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));

  function typeOf(variableName: string): ts.Type {
    let found: ts.Type | undefined;
    function visit(node: ts.Node) {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === variableName
      ) {
        found = typeChecker.getTypeAtLocation(node);
      }
      if (!found) ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    if (!found) throw new Error(`No variable named ${variableName}`);
    return found;
  }

  return { diagnostics, typeOf, typeChecker };
}

describe('providers registered in a root cli() builder', () => {
  it('are injectable via getCommandContext(app)', () => {
    const { diagnostics, typeOf, typeChecker } = analyze(`
      const app = cli('app', {
        builder: (args) =>
          args.provide('logger', { factory: () => new Logger() }),
        handler: () => {},
      });

      const logger = getCommandContext(app).inject('logger');
    `);

    expect(diagnostics).toEqual([]);
    expect(typeChecker.typeToString(typeOf('logger'))).toBe('Logger');
  });

  it('are injectable via context.command in the handler', () => {
    const { diagnostics, typeOf, typeChecker } = analyze(`
      cli('app', {
        builder: (args) =>
          args.provide('logger', { factory: () => new Logger() }),
        handler: (args, context) => {
          const logger = context.command.getContext().inject('logger');
        },
      });
    `);

    expect(diagnostics).toEqual([]);
    expect(typeChecker.typeToString(typeOf('logger'))).toBe('Logger');
  });

  it('are injectable via context.command in a subcommand handler', () => {
    const { diagnostics, typeOf, typeChecker } = analyze(`
      cli('app').command('run', {
        builder: (args) =>
          args.provide('logger', { factory: () => new Logger() }),
        handler: (args, context) => {
          const logger = context.command.getContext().inject('logger');
        },
      });
    `);

    expect(diagnostics).toEqual([]);
    expect(typeChecker.typeToString(typeOf('logger'))).toBe('Logger');
  });
});
