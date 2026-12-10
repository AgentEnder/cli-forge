/**
 * Tests for oneOf option type inference through the CLI layer.
 *
 * These tests validate that:
 * - oneOf options produce correct union types in handler args
 * - choices narrowing works with boolean entries (distribution bug regression)
 * - default/required interact correctly with oneOf unions
 * - multiple options with oneOf produce correct combined types
 */
import { describe, it, expect } from 'vitest';
import { createTestProgram } from './compiler.js';
import * as ts from 'typescript';

/**
 * Find the handler parameter type from a fluent .handler() call
 * or a command config { handler: (args) => ... }.
 */
function findHandlerParamType(
  code: string
): { type: ts.Type; typeString: string; typeChecker: ts.TypeChecker } | null {
  const { typeChecker, sourceFile } = createTestProgram(code);

  function visit(node: ts.Node): ts.Type | null {
    // Match .handler((args) => ...) fluent call
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'handler' &&
      node.arguments.length > 0 &&
      ts.isArrowFunction(node.arguments[0])
    ) {
      const arrowFn = node.arguments[0] as ts.ArrowFunction;
      if (arrowFn.parameters.length > 0) {
        return typeChecker.getTypeAtLocation(arrowFn.parameters[0]);
      }
    }

    // Match handler: (args) => ... in command config
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'handler' &&
      ts.isArrowFunction(node.initializer)
    ) {
      const arrowFn = node.initializer;
      if (arrowFn.parameters.length > 0) {
        return typeChecker.getTypeAtLocation(arrowFn.parameters[0]);
      }
    }

    let result: ts.Type | null = null;
    ts.forEachChild(node, (child) => {
      if (!result) {
        result = visit(child);
      }
    });
    return result;
  }

  const type = visit(sourceFile);
  if (!type) return null;

  return {
    type,
    typeString: typeChecker.typeToString(type),
    typeChecker,
  };
}

function getPropertyType(
  type: ts.Type,
  propName: string,
  checker: ts.TypeChecker
): string | null {
  const prop = type.getProperty(propName);
  if (!prop) return null;
  const propType = checker.getTypeOfSymbol(prop);
  return checker.typeToString(propType);
}

describe('CLI handler args expansion', () => {
  it('should produce a flat object type with no intersection markers', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test')
        .option('name', { type: 'string', required: true })
        .option('port', { type: 'number', default: 3000 })
        .option('verbose', { type: 'boolean' })
        .option('tags', { type: 'array', items: 'string' })
        .handler((args) => {
          console.log(args.name, args.port, args.verbose, args.tags);
        });
    `;

    const result = findHandlerParamType(code);
    expect(result).not.toBeNull();

    // Type string should be a flat object, not an intersection chain
    expect(result!.typeString).not.toContain('&');
    expect(result!.typeString).not.toContain('MakeUndefinedPropertiesOptional');
    expect(result!.typeString).not.toContain('Expand');

    // All properties present with correct types
    expect(getPropertyType(result!.type, 'name', result!.typeChecker)).toBe('string');
    expect(getPropertyType(result!.type, 'port', result!.typeChecker)).toBe('number');
    expect(getPropertyType(result!.type, 'verbose', result!.typeChecker)).toContain('boolean');
    expect(getPropertyType(result!.type, 'tags', result!.typeChecker)).toContain('string[]');
    expect(getPropertyType(result!.type, 'unmatched', result!.typeChecker)).toBe('string[]');
  });

  it('should preserve optionality: undefined for optional, none for required/defaulted', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test')
        .option('required', { type: 'string', required: true })
        .option('defaulted', { type: 'number', default: 42 })
        .option('optional', { type: 'boolean' })
        .handler((args) => {
          console.log(args.required, args.defaulted, args.optional);
        });
    `;

    const result = findHandlerParamType(code);
    expect(result).not.toBeNull();

    const requiredType = getPropertyType(result!.type, 'required', result!.typeChecker);
    const defaultedType = getPropertyType(result!.type, 'defaulted', result!.typeChecker);
    const optionalType = getPropertyType(result!.type, 'optional', result!.typeChecker);

    expect(requiredType).toBe('string');
    expect(requiredType).not.toContain('undefined');
    expect(defaultedType).toBe('number');
    expect(defaultedType).not.toContain('undefined');
    expect(optionalType).toContain('boolean');
    expect(optionalType).toContain('undefined');
  });

  it('should flatten object option properties into the args type', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test')
        .option('config', {
          type: 'object',
          properties: {
            host: { type: 'string', default: 'localhost' },
            port: { type: 'number', required: true },
          },
        })
        .option('verbose', { type: 'boolean' })
        .handler((args) => {
          console.log(args.config, args.verbose);
        });
    `;

    const result = findHandlerParamType(code);
    expect(result).not.toBeNull();

    expect(result!.typeString).not.toContain('&');
    expect(getPropertyType(result!.type, 'config', result!.typeChecker)).not.toBeNull();
    expect(getPropertyType(result!.type, 'verbose', result!.typeChecker)).toContain('boolean');
  });

  it('should flatten choices narrowing into the args type', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test')
        .option('format', {
          type: 'string',
          choices: ['json', 'yaml', 'xml'] as const,
          required: true,
        })
        .option('indent', { type: 'number', default: 2 })
        .handler((args) => {
          console.log(args.format, args.indent);
        });
    `;

    const result = findHandlerParamType(code);
    expect(result).not.toBeNull();

    expect(result!.typeString).not.toContain('&');
    const formatType = getPropertyType(result!.type, 'format', result!.typeChecker);
    expect(formatType).toMatch(/json|yaml|xml/);
    expect(formatType).not.toContain('undefined');
    expect(getPropertyType(result!.type, 'indent', result!.typeChecker)).toBe('number');
  });

  it('should flatten args in command config handler (not just fluent)', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test')
        .option('verbose', { type: 'boolean' })
        .command('serve', {
          builder: (cmd) => cmd
            .option('port', { type: 'number', default: 3000 })
            .option('host', { type: 'string', default: 'localhost' }),
          handler: (args) => {
            console.log(args.verbose, args.port, args.host);
          },
        });
    `;

    const result = findHandlerParamType(code);
    expect(result).not.toBeNull();

    expect(result!.typeString).not.toContain('&');
    expect(getPropertyType(result!.type, 'verbose', result!.typeChecker)).toContain('boolean');
    expect(getPropertyType(result!.type, 'port', result!.typeChecker)).toBe('number');
    expect(getPropertyType(result!.type, 'host', result!.typeChecker)).toBe('string');
  });
});

describe('oneOf Type Inference (CLI layer)', () => {
  it('should infer string | boolean union in handler args', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test')
        .option('color', {
          type: 'oneOf',
          valueTypes: [{ type: 'string' }, { type: 'boolean' }],
        })
        .handler((args) => {
          console.log(args.color);
        });
    `;

    const result = findHandlerParamType(code);
    expect(result).not.toBeNull();

    const colorType = getPropertyType(
      result!.type,
      'color',
      result!.typeChecker
    );
    expect(colorType).not.toBeNull();
    expect(colorType).toContain('string');
    expect(colorType).toContain('boolean');
  });

  it('should preserve boolean in union when choices are on string entry (distribution regression)', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test')
        .option('color', {
          type: 'oneOf',
          valueTypes: [
            { type: 'string', choices: ['auto', 'always', 'never'] as const },
            { type: 'boolean' },
          ],
          default: 'auto',
        })
        .handler((args) => {
          console.log(args.color);
        });
    `;

    const result = findHandlerParamType(code);
    expect(result).not.toBeNull();

    const colorType = getPropertyType(
      result!.type,
      'color',
      result!.typeChecker
    );
    expect(colorType).not.toBeNull();
    // Must include both the narrowed choices AND boolean
    expect(colorType).toContain('boolean');
    expect(colorType).toMatch(/auto|always|never/);
    // Must NOT include undefined (has default)
    expect(colorType).not.toContain('undefined');
  });

  it('should include undefined when no default or required', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test')
        .option('color', {
          type: 'oneOf',
          valueTypes: [{ type: 'string' }, { type: 'boolean' }],
        })
        .handler((args) => {
          console.log(args.color);
        });
    `;

    const result = findHandlerParamType(code);
    expect(result).not.toBeNull();

    const colorType = getPropertyType(
      result!.type,
      'color',
      result!.typeChecker
    );
    expect(colorType).toContain('undefined');
  });

  it('should produce flat type with all properties from multiple options', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test')
        .option('color', {
          type: 'oneOf',
          valueTypes: [
            { type: 'string', choices: ['auto', 'always', 'never'] as const },
            { type: 'boolean' },
          ],
          default: 'auto',
        })
        .option('verbose', { type: 'boolean' })
        .option('port', { type: 'number', default: 3000 })
        .handler((args) => {
          console.log(args.color, args.verbose, args.port);
        });
    `;

    const result = findHandlerParamType(code);
    expect(result).not.toBeNull();

    // All properties should be present on the type
    const colorType = getPropertyType(result!.type, 'color', result!.typeChecker);
    const verboseType = getPropertyType(result!.type, 'verbose', result!.typeChecker);
    const portType = getPropertyType(result!.type, 'port', result!.typeChecker);

    expect(colorType).toContain('boolean');
    expect(colorType).toMatch(/auto|always|never/);
    expect(verboseType).toContain('boolean');
    expect(portType).toContain('number');

    // The type string should NOT contain 'MakeUndefinedPropertiesOptional'
    // or intersection '&' markers — it should be a flat object
    expect(result!.typeString).not.toContain('MakeUndefinedPropertiesOptional');
  });

  it('should work with command config handler (not just fluent)', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test')
        .option('color', {
          type: 'oneOf',
          valueTypes: [{ type: 'string' }, { type: 'boolean' }],
          required: true,
        })
        .command('run', {
          handler: (args) => {
            console.log(args.color);
          },
        });
    `;

    const result = findHandlerParamType(code);
    expect(result).not.toBeNull();

    const colorType = getPropertyType(
      result!.type,
      'color',
      result!.typeChecker
    );
    expect(colorType).toContain('string');
    expect(colorType).toContain('boolean');
    expect(colorType).not.toContain('undefined');
  });

  it('should accept formatHelpText on a oneOf option', () => {
    const code = `
      import { cli } from 'cli-forge';

      cli('test').option('color', {
        type: 'oneOf',
        valueTypes: [{ type: 'string' }, { type: 'boolean' }],
        formatHelpText: (_option, defaultText) => \`\${defaultText} [custom]\`,
      });
    `;

    const { program, sourceFile } = createTestProgram(code);
    const messages = program
      .getSemanticDiagnostics(sourceFile)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    expect(messages).toEqual([]);
  });
});
