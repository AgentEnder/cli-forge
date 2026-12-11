/**
 * Tests for `inherits` and `excludes` on subcommands.
 *
 * A subcommand that sets either field should see only the parent options it
 * inherits, in both its builder and its handler.
 */
import { describe, it, expect } from 'vitest';
import * as ts from 'typescript';
import { createTestProgram } from './compiler.js';

const PARENT = `
  import { cli } from 'cli-forge';

  const app = cli('app')
    .option('verbose', { type: 'boolean' })
    .option('logFile', { type: 'string' })
    .option('dryRun', { type: 'boolean' });
`;

function compile(commandCode: string) {
  const { program, typeChecker, sourceFile } = createTestProgram(
    PARENT + commandCode
  );
  const diagnostics = program
    .getSemanticDiagnostics(sourceFile)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));

  let handlerArgs: ts.Type | undefined;
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'handler' &&
      ts.isArrowFunction(node.initializer) &&
      node.initializer.parameters.length > 0
    ) {
      handlerArgs = typeChecker.getTypeAtLocation(
        node.initializer.parameters[0]
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return {
    diagnostics,
    handlerKeys: handlerArgs?.getProperties().map((p) => p.name) ?? [],
  };
}

describe('Inherited option types', () => {
  it('narrows handler args to the options listed in `inherits`', () => {
    const { diagnostics, handlerKeys } = compile(`
      app.command('serve', {
        inherits: ['verbose'],
        builder: (cmd) => cmd.option('port', { type: 'number' }),
        handler: (args) => args.port,
      });
    `);
    expect(diagnostics).toEqual([]);
    expect(handlerKeys.sort()).toEqual(['--', 'port', 'unmatched', 'verbose']);
  });

  it('drops the options listed in `excludes`', () => {
    const { diagnostics, handlerKeys } = compile(`
      app.command('serve', {
        excludes: ['logFile'],
        handler: (args) => args.dryRun,
      });
    `);
    expect(diagnostics).toEqual([]);
    expect(handlerKeys.sort()).toEqual([
      '--',
      'dryRun',
      'unmatched',
      'verbose',
    ]);
  });

  it('inherits no parent options with `inherits: false`', () => {
    const { diagnostics, handlerKeys } = compile(`
      app.command('serve', {
        inherits: false,
        builder: (cmd) => cmd.option('port', { type: 'number' }),
        handler: (args) => args.port,
      });
    `);
    expect(diagnostics).toEqual([]);
    expect(handlerKeys.sort()).toEqual(['--', 'port', 'unmatched']);
  });

  it('rejects reading an option the command did not inherit', () => {
    const { diagnostics } = compile(`
      app.command('serve', {
        inherits: ['verbose'],
        handler: (args) => args.logFile,
      });
    `);
    expect(diagnostics.join('\n')).toContain(
      "Property 'logFile' does not exist"
    );
  });

  it('rejects a key that is not a parent option', () => {
    const { diagnostics } = compile(`
      app.command('serve', {
        inherits: ['verbos'],
        handler: () => undefined,
      });
    `);
    expect(diagnostics.join('\n')).toContain('verbos');
  });

  it('rejects setting both `inherits` and `excludes`', () => {
    const { diagnostics } = compile(`
      app.command('serve', {
        inherits: ['verbose'],
        excludes: ['logFile'],
        handler: () => undefined,
      });
    `);
    expect(diagnostics.join('\n')).toContain('No overload matches this call');
  });

  it('narrows handler args for `inherits` on a command config object', () => {
    const { diagnostics, handlerKeys } = compile(`
      app.command({
        name: 'serve',
        inherits: ['verbose'],
        builder: (cmd) => cmd.option('port', { type: 'number' }),
        handler: (args) => args.port,
      });
    `);
    expect(diagnostics).toEqual([]);
    expect(handlerKeys.sort()).toEqual(['--', 'port', 'unmatched', 'verbose']);
  });

  it('drops `excludes` keys on a command config object', () => {
    const { diagnostics, handlerKeys } = compile(`
      app.command({
        name: 'serve',
        excludes: ['logFile'],
        handler: (args) => args.dryRun,
      });
    `);
    expect(diagnostics).toEqual([]);
    expect(handlerKeys.sort()).toEqual([
      '--',
      'dryRun',
      'unmatched',
      'verbose',
    ]);
  });

  it('inherits nothing with `inherits: false` on a command config object', () => {
    const { diagnostics, handlerKeys } = compile(`
      app.command({
        name: 'serve',
        inherits: false,
        handler: (args) => args.unmatched,
      });
    `);
    expect(diagnostics).toEqual([]);
    expect(handlerKeys.sort()).toEqual(['--', 'unmatched']);
  });

  it('rejects reading an option a command config object did not inherit', () => {
    const { diagnostics } = compile(`
      app.command({
        name: 'serve',
        inherits: ['verbose'],
        handler: (args) => args.logFile,
      });
    `);
    expect(diagnostics.join('\n')).toContain(
      "Property 'logFile' does not exist"
    );
  });

  it('rejects a key that is not a parent option on a command config object', () => {
    const { diagnostics } = compile(`
      app.command({
        name: 'serve',
        inherits: ['verbos'],
        handler: () => undefined,
      });
    `);
    expect(diagnostics.join('\n')).toContain('verbos');
  });

  it('types the registered child from a command config object', () => {
    const { diagnostics } = compile(`
      const serve = app.command({
        name: 'serve',
        inherits: ['verbose'],
        handler: () => undefined,
      }).getChildren().serve;
      serve.command('nested', { handler: (args) => args.verbose });
    `);
    expect(diagnostics).toEqual([]);
  });

  it('rejects `inherits` on a standalone command object', () => {
    const { diagnostics } = compile(`
      app.commands({
        name: 'serve',
        inherits: false,
        handler: () => undefined,
      });
    `);
    expect(diagnostics.join('\n')).toContain(
      "not assignable to type 'undefined'"
    );
  });

  it('rejects `excludes` on a standalone command object', () => {
    const { diagnostics } = compile(`
      app.commands({
        name: 'serve',
        excludes: ['logFile'],
        handler: () => undefined,
      });
    `);
    expect(diagnostics.join('\n')).toContain(
      "not assignable to type 'undefined'"
    );
  });
});
