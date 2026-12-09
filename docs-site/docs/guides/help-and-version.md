---
title: Help & Version Customization
description: Customize or disable the built-in --help and --version flags, per-option help text, and error handling
nav:
  order: 8
---

# Help & version customization

CLI Forge registers `--help` and `--version` flags automatically. You can customize their output, disable them entirely, control how individual options appear in help text, and customize error handling with `.catch()`.

## Custom help output

Pass a callback to `.help()` to take full control of the help text. The callback receives a context object you can destructure:

<%= example('help-customization').region('help') %>

The `HelpContext` object contains:

| Property              | Description                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `args`                | The parsed arguments at the time `--help` was invoked. Typed as `Partial<TArgs>` since the parse may not have completed. |
| `cli`                 | The CLI instance for the command being helped.                                                                           |
| `renderDefaultHelp()` | Returns the full default help text. Call it to augment rather than replace.                                              |
| `options`             | Array of visible options, each with a `renderHelpText()` method (see [below](#working-with-options-in-help-callbacks)).  |

Because `args` includes everything parsed so far, you can vary the output based on other flags — for example, showing extra detail when `--verbose` is also passed.

## Custom version output

Pass a callback to `.version()` for custom version formatting. The `VersionContext` object works the same way:

<%= example('help-customization').region('version') %>

Chain `.version(string)` before `.version(callback)` to set the version string that `renderDefaultVersion()` returns. Without a string override, it defaults to the nearest `package.json` version.

Like help callbacks, version callbacks and string overrides propagate down the command tree, and each one resolves separately. `my-tool plugin --version` uses the closest callback and the closest string, starting from `plugin`. The callback formats the output, and `renderDefaultVersion()` returns the closest string. A root callback that calls `renderDefaultVersion()` therefore prints `plugin`'s own version string. A root callback that ignores it hides that string. The `cli` in the context is the command being asked for its version.

## Disabling --help or --version

Pass `false` to suppress help or version output:

```typescript
cli('my-tool')
  .help(false) // --help won't print help text
  .version(false); // --version won't print version
```

When disabled, the flag won't appear in help text and passing it won't print help or version output. The flag is still parsed, so the handler runs and receives `help: true` (or `version: true`). The `-h` alias stays reserved for `--help`, so it can't be reused for another option.

Disabling is inherited. `.help(false)` or `.version(false)` on the root also turns the flag off for every subcommand, so `my-tool build --help` runs the `build` handler too.

Disabling also works at any command level. You can disable help on a specific subcommand while keeping it active on the root:

```typescript
cli('my-tool').command('internal', {
  builder: (args) =>
    args
      .help(false) // no help for this subcommand
      .option('key', { type: 'string' }),
  handler: (args) => {
    /* ... */
  },
});
```

Calling `.help()`, `.help(callback)`, `.version()` or `.version(string | callback)` after disabling re-enables the feature. On a subcommand, this re-enables it for that subcommand and its descendants even when an ancestor disabled it.

## Help callback inheritance

Help callbacks propagate down the command tree. If a subcommand doesn't define its own `.help()` callback, it inherits from its closest ancestor that has one:

```typescript
cli('my-tool')
  .help(({ renderDefaultHelp }) => {
    return `my-tool v1.0.0\n\n${renderDefaultHelp()}`;
  })
  .command('build', {
    builder: (args) => args.option('watch', { type: 'boolean' }),
    handler: (args) => {
      /* ... */
    },
  })
  .command('serve', {
    builder: (args) =>
      args
        // Override the inherited help callback for this subcommand only
        .help(({ renderDefaultHelp }) => {
          return `Server Help\n\n${renderDefaultHelp()}`;
        })
        .option('port', { type: 'number', default: 3000 }),
    handler: (args) => {
      /* ... */
    },
  });
```

Running `my-tool build --help` uses the root help callback. Running `my-tool serve --help` uses the serve-specific one.

## Working with options in help callbacks

The `options` array in the help context gives you each visible (non-hidden, non-positional) option as an `OptionInfo` object:

| Property           | Description                                                                      |
| ------------------ | -------------------------------------------------------------------------------- |
| `key`              | The option's storage key (e.g. `"port"`).                                        |
| `config`           | The full option configuration object.                                            |
| `renderHelpText()` | Renders the help line for this option, respecting any `formatHelpText` override. |

This is useful for building fully custom help layouts:

```typescript
cli('my-tool')
  .option('port', { type: 'number', description: 'Port to listen on' })
  .option('host', { type: 'string', description: 'Hostname' })
  .help(({ options }) => {
    const lines = ['my-tool options:', ''];
    for (const opt of options) {
      // renderHelpText() applies any per-option formatHelpText override
      lines.push(opt.renderHelpText());
    }
    return lines.join('\n');
  });
```

## Per-option help text

Add a `formatHelpText` callback to any option to customize how that specific option renders in help output:

<%= example('help-customization').region('options') %>

The callback receives the option's configuration object and the default text string. Return the replacement line for that option in the help output. Options without `formatHelpText` render normally. Properties of `object` options accept `formatHelpText` too, at any nesting depth.

When a help callback calls `option.renderHelpText()`, per-option `formatHelpText` overrides are automatically applied.

## Error handling with .catch()

By default, CLI Forge prints help text and error details when validation fails (e.g., a required option is missing) or a command handler throws. Use `.catch()` to replace this behavior, similar to how `Promise.catch()` works:

<%= example('help-customization').region('catch') %>

The catch handler receives:

| Parameter                     | Description                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `error`                       | The error that was thrown.                                                                                          |
| `context.cli`                 | The CLI instance.                                                                                                   |
| `context.exit(code?)`         | Exit the process. Calls `process.exit` when `process` exists and does nothing otherwise (for example in a browser). |
| `context.renderDefaultHelp()` | Renders the default help text, useful for including in custom error output.                                         |

When a `.catch()` handler is registered, it replaces the whole error-handler chain. That covers validation errors, errors thrown by command handlers, the default validation error handler and any handlers added with `.errorHandler()`. Async handlers are awaited.

Like help callbacks, catch handlers propagate down the command tree. A subcommand's own `.catch()` handles its errors, and a subcommand without one uses its closest ancestor's. The `cli` in the context is the command that was running. It follows `Promise.catch()` semantics: if the handler returns normally, the error is suppressed and `forge()` resolves with the arguments parsed before the error. Those arguments may be incomplete, for example missing a required option. If the handler rethrows (or throws a new error), the error propagates to callers of `forge()`.
