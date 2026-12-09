 
import {
  ArgvParser,
  calculateSuggestedString,
  EnvOptionConfig,
  LocalizationDictionary,
  LocalizationFunction,
  OptionConfig,
  ParsedArgs,
  ParserOptions,
  StrictOptions,
  UnknownArgumentError,
  UnknownOptionError,
  ValidationFailedError,
  fromCamelOrDashedCaseToConstCase,
  hideBin,
  type ConfigurationFiles,
} from '@cli-forge/parser';
import { readOptionGroupsForCLI } from './cli-option-groups';
import { contextStorage, ForgeContextData } from './async-context';
import { getCommandContext } from './context';
import type { CommandContext, ProvidersFromChain } from './context';
import { formatHelp, renderOptionHelpText } from './format-help';
// Lazy-imported to avoid pulling Node-only modules (readline, child_process)
// into the module graph when bundled for the browser.
type InteractiveShellModule = typeof import('./interactive-shell.js');
let _shellModule: InteractiveShellModule | null = null;
async function getInteractiveShellModule(): Promise<InteractiveShellModule> {
  if (!_shellModule) {
    _shellModule = await import('./interactive-shell.js');
  }
  return _shellModule;
}
import {
  AnyCLI,
  CatchHandler,
  CLI,
  CLICommandOptions,
  CLIHandlerContext,
  Command,
  CommandInheritance,
  ErrorHandler,
  HandlerExecutionError,
  HelpCallback,
  HelpContext,
  OptionInfo,
  OptionKeys,
  SDKCommand,
  VersionCallback,
  VersionContext,
} from './public-api';
import type {
  CompletionCallback,
  OptionCompletionCallback,
} from './completion-types';
import type { PromptProvider, PromptOptionConfig } from './prompt-types';
import { resolvePrompts } from './resolve-prompts';
import { getCallingFile, getParentPackageJson } from './utils';

/** Type alias for an InternalCLI instance with any type parameters. */
export type AnyInternalCLI = InternalCLI<any, any, any, any, any>;

type ProviderRegistration =
  | { type: 'eager'; value: unknown }
  | { type: 'factory'; factory: Function; lifetime: 'global' | 'executionScope' };

/**
 * Monotonic counter used to stamp every `InternalCLI` instance with a
 * process-unique `commandId` at construction time. Used by
 * {@link getCommandContext} to verify at runtime that a CLI instance passed
 * as a type witness actually belongs to the currently-executing command
 * chain — which catches the class of bug where the user passes the wrong
 * CLI (a sibling, an unrelated app) as the type witness and silently gets
 * incorrect `inject()` types.
 */
let _internalCliIdCounter = 0;

/**
 * The base class for a CLI application. This class is used to define the structure of the CLI.
 *
 * {@link cli} is provided as a small helper function to create a new CLI instance.
 *
 * @example
 * ```ts
 * import { cli } from 'cli-forge';
 *
 * cli('basic-cli').command('hello', {
 *   builder: (args) =>
 *    args.option('name', {
 *      type: 'string',
 *    }),
 *   handler: (args) => {
 *     console.log(`Hello, ${args.name}!`);
 *   }).forge();
 * ```
 */
/**
 * Cross-realm brand symbol used to identify InternalCLI instances across
 * different copies of the cli-forge package (e.g. when pnpm resolves
 * multiple copies due to differing peer dependencies). `Symbol.for()`
 * returns the same symbol globally, so the brand check works even when
 * `instanceof` would fail.
 */
const CLI_FORGE_BRAND = Symbol.for('cli-forge:InternalCLI');

/**
 * Keys a subcommand always inherits. Every command registers `help` and
 * `version`, and `unmatched` and `--` are parse results, not options.
 */
const ALWAYS_INHERITED = new Set(['help', 'version', 'unmatched', '--']);

export class InternalCLI<
  TArgs extends ParsedArgs = ParsedArgs,
  THandlerReturn = void,

  TChildren = {},
  TParent = undefined,
  TProviders = {}
> implements CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>
{
  /**
   * Cross-realm brand for identifying InternalCLI instances across
   * different package copies. See {@link CLI_FORGE_BRAND}.
   */
  readonly [CLI_FORGE_BRAND] = true;

  /**
   * Check whether `obj` is an InternalCLI instance, even when it was
   * created by a different copy of the cli-forge package.
   */
  static isInternalCLI(
    obj: unknown
  ): obj is AnyInternalCLI {
    return (
      obj != null &&
      typeof obj === 'object' &&
      CLI_FORGE_BRAND in obj
    );
  }

  /**
   * For internal use only. Stick to properties available on {@link CLI}.
   */
  registeredCommands: Record<string, AnyInternalCLI> = {};

  /**
   * Process-unique identifier stamped at construction time. Used to
   * validate at runtime that a CLI instance passed to `getCommandContext`
   * actually belongs to the active command chain. Never mutated once set —
   * builders, handlers, and middleware see the same value for the lifetime
   * of the instance, even across clones.
   *
   * For internal use only.
   */
  readonly commandId: string;

  /**
   * Registered DI providers keyed by name.
   * For internal use only.
   */
  registeredProviders: Map<string, ProviderRegistration> = new Map();

  /**
   * For internal use only. Stick to properties available on {@link CLI}.
   */
  commandChain: string[] = [];

  /**
   * Reference to the parent CLI instance, if this command was registered as a subcommand.
   * For internal use only. Use `getParent()` instead.
   */
  private _parent?: AnyInternalCLI;

  private requiresCommand: 'IMPLICIT' | 'EXPLICIT' | false = 'IMPLICIT';

  private _configuration?: CLICommandOptions<any, any> &
    CommandInheritance<string>;

  private _versionOverride?: string;

  /**
   * `false` disables `--version`, `true` re-enables it, `undefined` inherits
   * from the nearest ancestor.
   */
  private _versionEnabled?: boolean;

  private _versionCallback?: VersionCallback<TArgs>;

  /**
   * `false` disables `--help`, `true` re-enables it, `undefined` inherits
   * from the nearest ancestor.
   */
  private _helpEnabled?: boolean;

  private _helpCallback?: HelpCallback<TArgs>;

  private _catchHandler?: CatchHandler<TArgs>;

  // Default error handler chain. User-registered handlers are prepended via
  // `errorHandler()` and run first, so these act as fallbacks. Handlers that
  // don't match the error type should re-throw to pass the error to the next
  // handler in the chain.
  private registeredErrorHandlers: Array<ErrorHandler> = [
    // Specific: print parse/validation failures using the familiar format.
    (e: unknown, actions) => {
      if (!(e instanceof ValidationFailedError)) throw e;
      this.printHelp();
      console.log();
      console.log(e.message);

      let currentCommand: InternalCLI<any, any, any, any> = this;
      for (const cmd of this.commandChain) {
        const next = currentCommand.registeredCommands[cmd];
        if (!next) break;
        currentCommand = next;
      }
      const subcommandNames = Object.keys(
        currentCommand.registeredCommands
      ).filter((name) => name !== '$0');

      for (const err of e.errors) {
        console.log(`  - ${err.message}`);
        if (err instanceof UnknownOptionError) {
          const suggestion = err.suggestedOptions[0];
          if (suggestion) {
            console.log(`    (did you mean '${suggestion}'?)`);
          }
          continue;
        }
        if (
          err instanceof UnknownArgumentError &&
          subcommandNames.length > 0 &&
          !err.input.startsWith('-')
        ) {
          const suggestion = calculateSuggestedString(
            err.input,
            subcommandNames
          );
          if (suggestion) {
            console.log(`    (did you mean '${suggestion}'?)`);
          }
        }
      }
      actions.exit(1);
    },
    // Handler failures: print the error and help, and set exitCode. This
    // does not exit, so forge() resolves and the process ends on its own.
    // Other errors pass through and reject forge().
    (e: unknown) => {
      if (!(e instanceof HandlerExecutionError)) throw e;
      if (typeof process !== 'undefined') process.exitCode = 1;
      console.error(e);
      this.printHelp();
    },
  ];

  private registeredMiddleware = new Set<
    (args: TArgs) => void | unknown | Promise<void> | Promise<unknown>
  >();

  private registeredInitHooks: Array<
    (cli: any, args: TArgs) => Promise<void> | void
  > = [];

  registeredPromptProviders: PromptProvider[] = [];

  /**
   * Stores prompt config for each option, keyed by option name.
   * Set when .option() is called with a `prompt` property.
   */
  promptConfigs: Map<string, PromptOptionConfig<any>> = new Map();

  /**
   * Custom completion callback for this command level.
   * Set when .completion() is called with a callback argument.
   */
  completionCallback?: CompletionCallback<any>;

  /**
   * Per-option completion callbacks, keyed by option name.
   * Set when .option() is called with a `completion` property.
   */
  completionConfigs: Map<string, OptionCompletionCallback<any>> = new Map();

  /**
   * Whether .completion() has been called on this CLI instance.
   */
  private _completionEnabled = false;

  /**
   * Set when a `$0` alias replaces the root builder via `.command()`.
   * The $0 builder should only run if no explicit subcommand is given,
   * so `forge()` defers it until the discovery loop confirms no match.
   */
  private builderIsFrom$0Alias = false;

  /**
   * A list of option groups that have been registered with the CLI. Grouped Options are displayed together in the help text.
   *
   * For internal use only. Stick to properties available on {@link CLI}.
   */
  registeredOptionGroups: Array<{
    label: string;
    sortOrder: number;
    keys: Array<keyof TArgs>;
  }> = [];

  getGroupedOptions() {
    return readOptionGroupsForCLI(this);
  }

  get configuration() {
    return this._configuration;
  }

  private set configuration(
    value:
      | (CLICommandOptions<any, any> & CommandInheritance<string>)
      | undefined
  ) {
    this._configuration = value;
  }

  /**
   * The parser used to parse the arguments for the current command.
   *
   * Meant for internal use only. Stick to properties available on {@link CLI}.
   *
   * If you need this kind of info, please open an issue on the GitHub repo with
   * your use case.
   */
  parser = new ArgvParser<TArgs>({
    unmatchedParser: (arg) => {
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      let currentCommand: AnyInternalCLI = this;
      for (const command of this.commandChain) {
        currentCommand = currentCommand.registeredCommands[command];
      }
      const command = currentCommand.registeredCommands[arg];
      if (command && command.configuration) {
        command.parser = this.parser;
        command.configuration.builder?.(command as any);
        this.commandChain.push(arg);
        return true;
      }
      return false;
    },
  })
    .option('help', {
      type: 'boolean',
      alias: ['h'],
      description: 'Show help for the current command',
    })
    .option('version', {
      type: 'boolean',
      description: 'Show the version number for the CLI',
    });

  /**
   * @param name What should the name of the cli command be?
   * @param configuration Configuration for the current CLI command.
   */
  constructor(
    public name: string,
    rootCommandConfiguration?: CLICommandOptions<
      TArgs,
      any,
      THandlerReturn,
      TChildren
    >
  ) {
    // Stamp a stable, immutable identifier so `getCommandContext(cli)` can
    // verify at runtime that this instance is part of the active command
    // chain. The format is `${name}#${counter}` for debuggability — the
    // counter guarantees uniqueness even when two commands share a name.
    this.commandId = `${name}#${++_internalCliIdCounter}`;
    if (rootCommandConfiguration) {
      this.withRootCommandConfiguration(rootCommandConfiguration as any);
    } else {
      this.requiresCommand = 'IMPLICIT';
    }
  }

  withRootCommandConfiguration<TRootCommandArgs extends TArgs>(
    configuration: CLICommandOptions<TArgs, TRootCommandArgs>
  ): InternalCLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this.configuration = configuration;
    this.requiresCommand = configuration.handler ? false : 'IMPLICIT';
    return this;
  }

  /**
   * Resolves the target command at the end of the command chain.
   * Returns `this` if the command chain is empty.
   */
  private resolveTargetCommand(): InternalCLI<any, any, any, any> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let cmd: InternalCLI<any, any, any, any> = this;
    for (const key of this.commandChain) {
      cmd = cmd.registeredCommands[key];
    }
    return cmd;
  }

  command<
    TCommand extends Command<TArgs, any, any, any>
  >(
    cmd: TCommand
  ): CLI<
    TArgs,
    THandlerReturn,
    TChildren & import('./public-api').CommandToChildEntry<
      TCommand,
      CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>
    >,
    TParent,
    TProviders
  >;
  command<
    TCommandArgs extends ParsedArgs & Pick<TArgs, TInherited>,
    TChildHandlerReturn,
    TKey extends string,
    TChildChildren = {},
    TChildProviders = {},
    TInherited extends OptionKeys<TArgs> = never
  >(
    key: TKey,
    options: CLICommandOptions<
      ParsedArgs & Pick<TArgs, TInherited>,
      TCommandArgs,
      TChildHandlerReturn,
      TChildren,
      CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
      TChildChildren,
      TChildProviders
    > &
      Required<Pick<CommandInheritance<TInherited>, 'inherits'>> & {
        excludes?: never;
      }
  ): CLI<
    TArgs,
    THandlerReturn,
    TChildren & {
      [key in TKey]: CLI<
        TCommandArgs,
        TChildHandlerReturn,
        TChildChildren,
        CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
        TChildProviders
      >;
    },
    TParent,
    TProviders
  >;
  command<
    TCommandArgs extends ParsedArgs & Omit<TArgs, TExcluded>,
    TChildHandlerReturn,
    TKey extends string,
    TChildChildren = {},
    TChildProviders = {},
    TExcluded extends OptionKeys<TArgs> = never
  >(
    key: TKey,
    options: CLICommandOptions<
      ParsedArgs & Omit<TArgs, TExcluded>,
      TCommandArgs,
      TChildHandlerReturn,
      TChildren,
      CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
      TChildChildren,
      TChildProviders
    > &
      Required<Pick<CommandInheritance<TExcluded>, 'excludes'>> & {
        inherits?: never;
      }
  ): CLI<
    TArgs,
    THandlerReturn,
    TChildren & {
      [key in TKey]: CLI<
        TCommandArgs,
        TChildHandlerReturn,
        TChildChildren,
        CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
        TChildProviders
      >;
    },
    TParent,
    TProviders
  >;
  command<
    TCommandArgs extends ParsedArgs & Pick<TArgs, TInherited>,
    TChildHandlerReturn,
    TKey extends string,
    TChildChildren = {},
    TChildProviders = {},
    TInherited extends OptionKeys<TArgs> = never
  >(
    options: { name: TKey } & CLICommandOptions<
      ParsedArgs & Pick<TArgs, TInherited>,
      TCommandArgs,
      TChildHandlerReturn,
      TChildren,
      CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
      TChildChildren,
      TChildProviders
    > &
      Required<Pick<CommandInheritance<TInherited>, 'inherits'>> & {
        excludes?: never;
      }
  ): CLI<
    TArgs,
    THandlerReturn,
    TChildren & {
      [key in TKey]: CLI<
        TCommandArgs,
        TChildHandlerReturn,
        TChildChildren,
        CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
        TChildProviders
      >;
    },
    TParent,
    TProviders
  >;
  command<
    TCommandArgs extends ParsedArgs & Omit<TArgs, TExcluded>,
    TChildHandlerReturn,
    TKey extends string,
    TChildChildren = {},
    TChildProviders = {},
    TExcluded extends OptionKeys<TArgs> = never
  >(
    options: { name: TKey } & CLICommandOptions<
      ParsedArgs & Omit<TArgs, TExcluded>,
      TCommandArgs,
      TChildHandlerReturn,
      TChildren,
      CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
      TChildChildren,
      TChildProviders
    > &
      Required<Pick<CommandInheritance<TExcluded>, 'excludes'>> & {
        inherits?: never;
      }
  ): CLI<
    TArgs,
    THandlerReturn,
    TChildren & {
      [key in TKey]: CLI<
        TCommandArgs,
        TChildHandlerReturn,
        TChildChildren,
        CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
        TChildProviders
      >;
    },
    TParent,
    TProviders
  >;
  command<
    TCommandArgs extends TArgs,
    TChildHandlerReturn = void,
    TCommandName extends string = string,
    TChildChildren = {},
    TChildProviders = {}
  >(
    key: TCommandName,
    options: CLICommandOptions<
      TArgs,
      TCommandArgs,
      TChildHandlerReturn,
      TChildren,
      CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
      TChildChildren,
      TChildProviders
    >
  ): CLI<
    TArgs,
    THandlerReturn,
    TChildren & {
      [key in TCommandName]: CLI<
        TCommandArgs,
        TChildHandlerReturn,
        TChildChildren,
        CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
        TChildProviders
      >;
    },
    TParent,
    TProviders
  >;
  command(
    keyOrCommand:
      | string
      | Command<any, any, any, any>
      | ({ name: string } & CLICommandOptions<
          any,
          any,
          any,
          any,
          any,
          any,
          any
        > &
          CommandInheritance<string>),
    options?: CLICommandOptions<any, any, any, any, any, any, any> &
      CommandInheritance<string>
  ): any {
    if (typeof keyOrCommand === 'string') {
      const key = keyOrCommand;
      if (!options) {
        throw new Error(
          'options must be provided when calling `command` with a string'
        );
      }
      if (options.inherits !== undefined && options.excludes !== undefined) {
        throw new Error(
          `Command '${key}' sets both \`inherits\` and \`excludes\`. Use one or the other.`
        );
      }
      if (key === '$0' || options.alias?.includes('$0')) {
        this.withRootCommandConfiguration({
          ...this._configuration,
          builder: options.builder as any,
          handler: options.handler as any,
          description: options.description,
        });
        // Defer the builder when it came from an alias (e.g.,
        // command('search', { alias: ['$0'] })), or when the command
        // filters its inheritance and must build on a filtered parser.
        // Otherwise a `$0` key IS the root and its builder runs normally.
        if (
          (key !== '$0' && options.alias?.includes('$0')) ||
          options.inherits !== undefined ||
          options.excludes !== undefined
        ) {
          this.builderIsFrom$0Alias = true;
        }
      }
      const cmd = new InternalCLI<TArgs, TChildHandlerReturn>(
        key
      ).withRootCommandConfiguration(options as any);
      cmd._parent = this;

      // Get localized command name
      const localizedKey = this.getLocalizedCommandName(key);

      // Register under the default key
      this.registeredCommands[key] = cmd;

      // If localized name is different, also register under localized name as an alias
      if (localizedKey !== key) {
        this.registeredCommands[localizedKey] = cmd;
      }

      if (options.alias) {
        for (const alias of options.alias) {
          this.registeredCommands[alias] = cmd;
        }
      }
    } else if (InternalCLI.isInternalCLI(keyOrCommand)) {
      const cmd = keyOrCommand as AnyInternalCLI;
      if (cmd.name === '$0') {
        this.withRootCommandConfiguration(cmd.configuration as any);
        this.adoptBuiltinCustomization(cmd);
        // Copy any commands registered on the $0 instance (e.g. subcommands
        // added via `.commands()` after the $0 CLI was created).
        for (const [key, subcmd] of Object.entries(cmd.registeredCommands)) {
          subcmd._parent = this;
          this.registeredCommands[key] = subcmd;
        }
        return this as any;
      }
      cmd._parent = this;
      this.registeredCommands[cmd.name] = cmd;
      if (cmd.configuration?.alias) {
        for (const alias of cmd.configuration.alias) {
          this.registeredCommands[alias] = cmd;
        }
      }
    } else {
      const { name, ...configuration } = keyOrCommand as {
        name: string;
      } & CLICommandOptions<TArgs, TCommandArgs>;
      this.command<TCommandArgs>(name, configuration);
    }
    return this as any;
  }

  /**
   * Applies the help, version and catch settings of a prebuilt `$0` command
   * to this command. Settings the `$0` command never set are left alone.
   */
  private adoptBuiltinCustomization(from: AnyInternalCLI) {
    if (from._helpEnabled === false) {
      this.help(false);
    } else if (from._helpEnabled === true) {
      this.help(from._helpCallback);
    }

    if (from._versionEnabled === false) {
      this.version(false);
    } else if (from._versionEnabled === true) {
      if (from._versionOverride !== undefined) {
        this.version(from._versionOverride);
      }
      if (from._versionCallback) {
        this.version(from._versionCallback);
      }
      if (from._versionOverride === undefined && !from._versionCallback) {
        this.version();
      }
    }

    if (from._catchHandler) {
      this.catch(from._catchHandler);
    }
  }

  commands(...a0: Command[] | Command[][]): any {
    const commands = a0.flat();
    for (const val of commands) {
      this.command(val);
    }
    return this;
  }

  option<
    TOption extends string,
    const TOptionConfig extends OptionConfig<any, any, any>
  >(
    name: TOption,
    config: TOptionConfig & {
      prompt?: PromptOptionConfig<TArgs>;
      completion?: OptionCompletionCallback<TArgs>;
    }
  ) {
    const { prompt, completion: completionCb, ...parserConfig } = config;
    if (prompt !== undefined) {
      this.promptConfigs.set(name, prompt);
    }
    if (completionCb !== undefined) {
      this.completionConfigs.set(name, completionCb);
    }
    this.parser.option(name, parserConfig as TOptionConfig);
    // Interface modifies the return type to reflect new params, cast is necessay.... I think 🤔
    return this as any;
  }

  positional<
    TOption extends string,
    const TOptionConfig extends OptionConfig<any, any, any>
  >(
    name: TOption,
    config: TOptionConfig & {
      prompt?: PromptOptionConfig<TArgs>;
      completion?: OptionCompletionCallback<TArgs>;
    }
  ) {
    const { prompt, completion: completionCb, ...parserConfig } = config;
    if (prompt !== undefined) {
      this.promptConfigs.set(name, prompt);
    }
    if (completionCb !== undefined) {
      this.completionConfigs.set(name, completionCb);
    }
    this.parser.positional(name, parserConfig as TOptionConfig);
    // Interface modifies the return type to reflect new params, cast is necessay.... I think 🤔
    return this as any;
  }

  conflicts(
    ...args: [string, string, ...string[]]
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this.parser.conflicts(...args);
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  implies(
    option: string,
    ...impliedOptions: string[]
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this.parser.implies(option, ...impliedOptions);
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  env(
    a0: string | EnvOptionConfig | undefined = fromCamelOrDashedCaseToConstCase(
      this.name
    )
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    if (typeof a0 === 'string') {
      this.parser.env(a0);
    } else {
      a0.prefix ??= fromCamelOrDashedCaseToConstCase(this.name);
      this.parser.env(a0);
    }
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  localize(
    dictionaryOrFn: LocalizationDictionary | LocalizationFunction,
    locale?: string
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    if (typeof dictionaryOrFn === 'function') {
      this.parser.localize(dictionaryOrFn);
    } else {
      this.parser.localize(dictionaryOrFn, locale);
    }
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  /**
   * Gets the localized display name for a command key.
   * @param key The command key
   * @returns The localized command name, or the original key if not localized
   */
  getLocalizedCommandName(key: string): string {
    return this.parser.getDisplayKey(key);
  }

  demandCommand(): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this.requiresCommand = 'EXPLICIT';
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  strict(
    enable: boolean | StrictOptions = true
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this.parser.options.strict = enable;
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  usage(usageText: string): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this.configuration ??= {};
    this.configuration.usage = usageText;
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  hidden(hidden = true): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this.configuration ??= {};
    this.configuration.hidden = hidden;
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  examples(
    ...examples: string[]
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this.configuration ??= {};
    this.configuration.examples ??= [];
    this.configuration.examples.push(...examples);
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  version(
    overrideOrCallbackOrEnabled?: string | false | VersionCallback<TArgs>
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    if (overrideOrCallbackOrEnabled === false) {
      this._versionEnabled = false;
      this._versionCallback = undefined;
      this._versionOverride = undefined;
    } else if (typeof overrideOrCallbackOrEnabled === 'function') {
      this._versionEnabled = true;
      this._versionCallback = overrideOrCallbackOrEnabled;
    } else {
      this._versionEnabled = true;
      this._versionOverride = overrideOrCallbackOrEnabled;
    }
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  help(
    callbackOrEnabled?: false | HelpCallback<TArgs>
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    if (callbackOrEnabled === false) {
      this._helpEnabled = false;
      this._helpCallback = undefined;
    } else {
      this._helpEnabled = true;
      this._helpCallback = callbackOrEnabled;
    }
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  catch(
    handler: CatchHandler<TArgs>
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this._catchHandler = handler;
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  /**
   * Builds the array of {@link OptionInfo} for visible options, each with
   * a `renderHelpText()` that respects per-option `formatHelpText` overrides.
   */
  private buildOptionInfos(): OptionInfo[] {
    const hiddenKeys = this.getDisabledBuiltinKeys();
    // A command that filters its inheritance has its own parser.
    const parser = this.resolveTargetCommand().parser;
    const opts = Object.values(parser.configuredOptions).filter(
      (c) =>
        !c.positional && !c.hidden && !(hiddenKeys && hiddenKeys.has(c.key))
    );
    return opts.map((opt) => ({
      key: opt.key,
      config: opt,
      renderHelpText: () =>
        renderOptionHelpText(opt, parser.getDisplayKey(opt.key)),
    }));
  }

  /**
   * Gets help text for the current command as a string.
   * If a custom help callback is set on this command or an ancestor, it is used.
   * @param args Optional parsed args to pass to a custom help callback.
   * @returns Help text for the current command.
   */
  formatHelp(args?: Partial<TArgs>) {
    const hiddenKeys = this.getDisabledBuiltinKeys();
    const helpCallback = this.resolveHelpCallback();
    if (helpCallback) {
      const resolvedCmd = this.resolveTargetCommand();
      const context: HelpContext<TArgs> = {
        cli: resolvedCmd as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
        args: args ?? ({} as Partial<TArgs>),
        renderDefaultHelp: () =>
          formatHelp(this as AnyInternalCLI, hiddenKeys),
        options: this.buildOptionInfos(),
      };
      return helpCallback(context);
    }
    return formatHelp(this, hiddenKeys);
  }

  /**
   * Returns built-in option keys disabled on the resolved command,
   * so they can be filtered from help output.
   */
  private getDisabledBuiltinKeys(): Set<string> | undefined {
    const cmd = this.resolveTargetCommand();
    const keys = new Set<string>();
    if (!cmd.isHelpEnabled()) keys.add('help');
    if (!cmd.isVersionEnabled()) keys.add('version');
    return keys.size > 0 ? keys : undefined;
  }

  /**
   * Whether `--help` is active for this command. Inherits the nearest
   * ancestor's `.help(false)` unless this command re-enables it.
   */
  private isHelpEnabled(): boolean {
    return this.findInAncestors((cmd) => cmd._helpEnabled) ?? true;
  }

  /**
   * Whether `--version` is active for this command. Inherits the nearest
   * ancestor's `.version(false)` unless this command re-enables it.
   */
  private isVersionEnabled(): boolean {
    return this.findInAncestors((cmd) => cmd._versionEnabled) ?? true;
  }

  /**
   * Finds the `.catch()` handler for the resolved command, falling back to
   * the nearest ancestor that registered one.
   */
  private resolveCatchHandler(): CatchHandler<TArgs> | undefined {
    return this.resolveTargetCommand().findInAncestors(
      (cmd) => cmd._catchHandler
    );
  }

  /**
   * Walks the resolved command chain and then parent chain to find a custom
   * help callback. Returns undefined if none is found.
   */
  private resolveHelpCallback(): HelpCallback<TArgs> | undefined {
    return this.resolveTargetCommand().findInAncestors(
      (cmd) => cmd._helpCallback
    );
  }

  /**
   * Prints help text for the current command to the console.
   * @param args Optional parsed args to pass to a custom help callback.
   */
  printHelp(args?: Partial<TArgs>) {
    console.log(this.formatHelp(args));
  }

  middleware<TArgs2>(
    callback: (args: TArgs) => TArgs2 | Promise<TArgs2> | void | Promise<void>
  ): CLI<
    TArgs2 extends void ? TArgs : TArgs & TArgs2,
    THandlerReturn,
    TChildren,
    TParent,
    TProviders
  > {
    this.registeredMiddleware.add(callback);
    // If middleware returns void, TArgs doesn't change...
    // If it returns something, we need to merge it into TArgs...
    // that's not here though, its where we apply the middleware results.
    return this as any;
  }

  handler<R>(
    fn: (args: TArgs, context: any) => R
  ): CLI<TArgs, R, TChildren, TParent, TProviders> {
    if (!this._configuration) {
      this._configuration = {};
    }
    this._configuration.handler = fn as any;
    this.requiresCommand = false;
    return this as any;
  }

  provide(key: string, valueOrConfig: unknown): any {
    if (this.registeredProviders.has(key)) {
      throw new Error(`Provider '${key}' is already registered on this command.`);
    }
    if (
      valueOrConfig !== null &&
      typeof valueOrConfig === 'object' &&
      'factory' in valueOrConfig &&
      typeof (valueOrConfig as any).factory === 'function'
    ) {
      const config = valueOrConfig as { factory: Function; lifetime?: string };
      this.registeredProviders.set(key, {
        type: 'factory',
        factory: config.factory,
        lifetime: (config.lifetime as 'global' | 'executionScope') ?? 'executionScope',
      });
    } else {
      this.registeredProviders.set(key, { type: 'eager', value: valueOrConfig });
    }
    return this;
  }

  init(
    callback: (
      cli: CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
      args: TArgs
    ) => Promise<void> | void
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this.registeredInitHooks.push(callback);
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  completion(
    callback?: CompletionCallback<any>
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this._completionEnabled = true;
    if (callback) {
      this.completionCallback = callback;
    }

    // Only register completion infrastructure at root level (no parent)
    if (!this._parent) {
      this.parser.option('getCompletions', {
        type: 'boolean',
        hidden: true,
        description: 'Output shell completion suggestions',
      } as any);

      this.command('completion', {
        description: 'Install shell completion scripts',
        handler: async () => {
          const { installCompletionScripts } = await import(
            './completion-scripts.js'
          );
          await installCompletionScripts(this.name);
        },
      });
    }

    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  /**
   * Runs the current command.
   * @param cmd The command to run.
   * @param args The arguments to pass to the command.
   */
  async runCommand<T extends ParsedArgs>(
    args: T & { help?: boolean; version?: boolean },
    originalArgV: string[],
    executedMiddleware?: Set<(args: any) => void>,
    validationFailedError?: ValidationFailedError<any>
  ): Promise<T> {
    const middlewares = new Set<(args: any) => void>(this.registeredMiddleware);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let cmd: AnyInternalCLI = this;
    for (const command of this.commandChain) {
      cmd = cmd.registeredCommands[command];
      for (const mw of cmd.registeredMiddleware) {
        middlewares.add(mw);
      }
    }

    // Pre-handler: --version and --help.
    // These run with the resolved command so per-command disabling and
    // custom callbacks are naturally in scope.  They take priority over
    // validation errors so that `my-app --required-opt --help` still works.
    // Version runs on the resolved `cmd`. Help runs on `this` (root) so the
    // full command chain is available for rendering.
    if (args.version && cmd.isVersionEnabled()) {
      cmd.versionHandler(args as any);
      return args;
    }
    if (args.help && cmd.isHelpEnabled()) {
      this.printHelp(args as any);
      return args;
    }

    // If help/version didn't fire but we captured a validation error
    // during the final parse, throw it now.
    if (validationFailedError) {
      throw validationFailedError;
    }

    // A missing command is a user-facing prompt, not a programmer error.
    if (cmd.requiresCommand) {
      return this.reportCommandDiagnostic(
        `${[this.name, ...this.commandChain].join(' ')} requires a command`,
        args
      );
    }
    if (cmd.configuration?.handler) {
      for (const middleware of middlewares) {
        if (executedMiddleware?.has(middleware)) continue;
        const middlewareResult = await middleware(args as any);
        if (
          middlewareResult !== void 0 &&
          typeof middlewareResult === 'object'
        ) {
          args = middlewareResult as T;
        }
      }
      // Keep ALS context args in sync after middleware transformations
      const store = contextStorage.getStore();
      if (store) {
        store.args = args as Record<string, unknown>;
      }
      // Handler errors are wrapped in a HandlerExecutionError, with the
      // original on `.cause`, and run through the error handler chain here.
      // Once a handler accepts the error, forge() resolves with the args.
      try {
        await cmd.configuration.handler(args, {
          command: cmd as any,
        });
      } catch (cause) {
        const error = new HandlerExecutionError(
          [this.name, ...this.commandChain].join(' '),
          { cause }
        );
        // A `.catch()` handler replaces the chain, so leave the error to it.
        if (this.resolveCatchHandler()) throw error;
        if (!this.runErrorHandlers(error)) throw error;
      }
      return args;
    }

    // We can treat a command as a subshell if it has subcommands
    if (Object.keys(cmd.registeredCommands).length > 0) {
      if (typeof process === 'undefined' || !process.stdout?.isTTY) {
        // If we're not in a TTY (or in a browser), we can't run an interactive shell...
        // Maybe we should warn here?
      } else if (args.unmatched.length > 0) {
        // If there are unmatched args, we don't run an interactive shell...
        // this could represent a user misspelling a subcommand so it gets rather confusing.
        console.warn(
          `Warning: Unrecognized command or arguments: ${args.unmatched.join(
            ' '
          )}`
        );
        cmd.printHelp();
      } else {
        const shellMod = await getInteractiveShellModule();
        if (!shellMod.INTERACTIVE_SHELL) {
          const tui = new shellMod.InteractiveShell(
            this as unknown as AnyInternalCLI,
            {
              prependArgs: originalArgV,
            }
          );
          await new Promise<void>((res) => {
            ['SIGINT', 'SIGTERM', 'SIGQUIT'].forEach((s) =>
              process?.on(s, () => {
                tui.close();
                res();
              })
            );
          });
        }
      }
      return args;
    }

    // No handler and no subcommands, so there is nothing to run.
    return this.reportCommandDiagnostic(
      `${[this.name, ...this.commandChain].join(' ')} is not implemented.`,
      args
    );
  }

  /**
   * Reports a command that cannot run. A `.catch()` handler receives it as
   * an error; otherwise it prints with help and sets the exit code.
   */
  private reportCommandDiagnostic<T>(message: string, args: T): T {
    const error = new Error(message);
    if (this.resolveCatchHandler()) throw error;
    if (typeof process !== 'undefined') process.exitCode = 1;
    console.error(error);
    this.printHelp();
    return args;
  }

  getChildren(): TChildren {
    // Return a copy of registered commands, excluding aliases (same command registered under different keys)
    const children: Record<string, AnyInternalCLI> = {};
    const seen = new Set<AnyInternalCLI>();
    for (const [key, cmd] of Object.entries(this.registeredCommands)) {
      if (!seen.has(cmd)) {
        seen.add(cmd);
        children[key] = cmd;
      }
    }
    return children as TChildren;
  }

  getParent(): TParent {
    return this._parent as TParent;
  }

  getContext(): CommandContext<
    TArgs,
    ProvidersFromChain<TProviders, TParent>,
    TChildren
  > {
    // Delegate to getCommandContext(this) so the runtime chain validation
    // and error messaging stay in a single place.
    return getCommandContext(
      this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>
    ) as CommandContext<
      TArgs,
      ProvidersFromChain<TProviders, TParent>,
      TChildren
    >;
  }

  getBuilder():
    | (<
        TInit extends ParsedArgs,
        TInitHandlerReturn,
        TInitChildren,
        TInitParent,
        TInitProviders
      >(
        parser: CLI<TInit, TInitHandlerReturn, TInitChildren, TInitParent, TInitProviders>
      ) => CLI<
        TInit & TArgs,
        TInitHandlerReturn,
        TInitChildren & TChildren,
        TInitParent,
        TInitProviders
      >)
    | undefined {
    const builder = this.configuration?.builder;
    if (!builder) return undefined;
    // Return a composable builder that preserves input types
    return ((parser: AnyCLI) => builder(parser)) as any;
  }

  getHandler():
    | ((args: Omit<TArgs, keyof ParsedArgs>) => THandlerReturn)
    | undefined {
    const context: CLIHandlerContext<TChildren, TParent> = {
      command: this as unknown as CLI<any, any, TChildren, TParent, any>,
    };
    const handler = this._configuration?.handler;
    if (!handler) {
      return undefined;
    }
    return (args: Omit<TArgs, keyof ParsedArgs>) =>
      handler(
        args as TArgs,
        context as CLIHandlerContext<any, any>
      ) as THandlerReturn;
  }

  /**
   * Returns `cmd` and its ancestors, root first.
   */
  private collectCommandChain(cmd: AnyInternalCLI): AnyInternalCLI[] {
    const chain: AnyInternalCLI[] = [];
    let current: AnyInternalCLI | undefined = cmd;
    while (current) {
      chain.unshift(current);
      current = current._parent;
    }
    return chain;
  }

  sdk(): SDKCommand<TArgs, THandlerReturn, TChildren> {
    return this.buildSDKProxy(this) as SDKCommand<
      TArgs,
      THandlerReturn,
      TChildren
    >;
  }

  private buildSDKProxy(targetCmd: AnyInternalCLI): unknown {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;

    const invoke = async (
      argsOrArgv?: Record<string, unknown> | string[]
    ): Promise<THandlerReturn & { $args?: TArgs }> => {
      // Clone the target command to avoid mutating the original
      const cmd = targetCmd.clone();

      const handler = cmd._configuration?.handler;
      if (!handler) {
        throw new Error(`Command '${cmd.name}' has no handler`);
      }

      let parsedArgs: any;

      if (Array.isArray(argsOrArgv)) {
        // String array: full pipeline (parse → validate → middleware)
        // Run the builder first if present
        if (cmd._configuration?.builder) {
          cmd._configuration.builder(cmd as any);
        }
        const pendingDefaults = cmd.parser.resolveConfigDefaults();
        if (pendingDefaults) await pendingDefaults;
        parsedArgs = cmd.parser.parse(argsOrArgv);
      } else {
        // Object args: skip validation, apply defaults, run middleware
        // Run the builder first to register options and get defaults
        if (cmd._configuration?.builder) {
          cmd._configuration.builder(cmd as any);
        }
        // Build defaults from configured options
        const defaults: Record<string, unknown> = {};
        for (const [key, config] of Object.entries(
          cmd.parser.configuredOptions
        )) {
          if (config.default !== undefined) {
            defaults[key] = config.default;
          }
        }
        parsedArgs = {
          ...defaults,
          ...argsOrArgv,
          unmatched: [],
        };
      }

      // Run middleware from root to target. A command that filters its
      // inheritance drops the keys its ancestors' middleware added.
      const callerKeys = new Set(Object.keys(parsedArgs));
      const executed = new Set<(args: any) => unknown>();
      for (const level of self.collectCommandChain(targetCmd)) {
        if (level.filtersInheritance()) {
          for (const key of Object.keys(parsedArgs)) {
            if (!callerKeys.has(key) && !level.inherits(key)) {
              delete parsedArgs[key];
            }
          }
        }
        for (const mw of level.registeredMiddleware) {
          if (executed.has(mw)) {
            continue;
          }
          executed.add(mw);
          const middlewareResult = await mw(parsedArgs);
          if (
            middlewareResult !== void 0 &&
            typeof middlewareResult === 'object'
          ) {
            parsedArgs = middlewareResult;
          }
        }
      }

      // Build context data for ALS — collect providers from root down to cmd.
      // Walk from targetCmd so the chain holds the registered commands.
      const providerChain: AnyInternalCLI[] = [];
      let providerWalk: AnyInternalCLI | undefined = targetCmd;
      while (providerWalk) {
        providerChain.unshift(providerWalk);
        providerWalk = providerWalk._parent;
      }
      const sdkContextData: ForgeContextData = {
        args: parsedArgs as Record<string, unknown>,
        commandChain: [],
        // providerChain walks root -> ...ancestors -> targetCmd already,
        // so we reuse it for the id chain that getCommandContext validates.
        commandIdChain: providerChain.map((c) => c.commandId),
        providers: new Map(),
        providerFactories: new Map(),
        handlerPhase: true,
        resolving: new Set(),
        // Route context.updateConfig() through the root parser — the SDK
        // shares the same parser tree as forge(), so provenance and
        // default-path resolution line up with what the user would see
        // if they ran the CLI from argv.
        updateConfig: (valuesOrUpdater) =>
          this.parser.updateConfig(valuesOrUpdater as any),
      };
      for (const providerNode of providerChain) {
        for (const [key, reg] of providerNode.registeredProviders) {
          if (reg.type === 'eager') {
            sdkContextData.providers.set(key, reg.value);
          } else {
            sdkContextData.providerFactories.set(key, {
              factory: reg.factory,
              lifetime: reg.lifetime,
            });
          }
        }
      }

      // Execute handler inside ALS context
      const context: CLIHandlerContext<any, any> = {
        command: cmd as unknown as AnyCLI,
      };
      const result = await contextStorage.run(sdkContextData, async () => {
        return handler(parsedArgs, context);
      });

      // Try to attach $args to the result (fails silently for primitives)
      if (result !== null && typeof result === 'object') {
        try {
          (result as any).$args = parsedArgs;
        } catch {
          // Cannot attach to frozen objects or primitives, return as-is
        }
      }

      return result as any as THandlerReturn & { $args?: TArgs };
    };

    // Ensure builder has run to register all subcommands
    if (targetCmd._configuration?.builder) {
      targetCmd._configuration.builder(targetCmd as any);
    }

    // Create proxy that is both callable and has child properties
    return new Proxy(invoke, {
      get(_, prop: string) {
        // Handle special properties
        if (prop === 'then' || prop === 'catch' || prop === 'finally') {
          // Don't intercept Promise methods - this prevents issues with await
          return undefined;
        }

        const child = targetCmd.registeredCommands[prop];
        if (child) {
          return self.buildSDKProxy(child);
        }
        return undefined;
      },
    });
  }

  enableInteractiveShell(): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    if (this.requiresCommand === 'EXPLICIT') {
      throw new Error(
        'Interactive shell is not supported for commands that require a command.'
      );
    } else if (typeof process !== 'undefined' && process.stdout?.isTTY) {
      this.requiresCommand = false;
    }
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  /**
   * Walks from this command up the parent chain and returns the first
   * value `pick` yields.
   */
  private findInAncestors<T>(
    pick: (cmd: InternalCLI<any, any, any, any>) => T | undefined
  ): T | undefined {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let current: InternalCLI<any, any, any, any> | undefined = this;
    while (current) {
      const value = pick(current);
      if (value !== undefined) {
        return value;
      }
      current = current._parent;
    }
    return undefined;
  }

  private defaultVersionString(): string {
    const override = this.findInAncestors((cmd) => cmd._versionOverride);
    if (override) {
      return override;
    }
    let mainFile = typeof require !== 'undefined' ? require?.main?.filename : undefined;
    mainFile ??= getCallingFile();
    if (!mainFile) {
      return 'unknown';
    }
    try {
      const packageJson = getParentPackageJson(mainFile);
      return packageJson.version ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /**
   * Prints the version for this command. The callback and string override
   * come from this command or its nearest ancestor that sets them.
   */
  private versionHandler(args?: Partial<TArgs>) {
    const callback = this.findInAncestors((cmd) => cmd._versionCallback);
    if (callback) {
      const context: VersionContext<TArgs> = {
        cli: this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
        args: args ?? ({} as Partial<TArgs>),
        renderDefaultVersion: () => this.defaultVersionString(),
      };
      console.log(callback(context));
      return;
    }
    console.log(this.defaultVersionString());
  }

  /**
   * Runs `cb` and routes any error to the `.catch()` handler or the default
   * handler chain.
   *
   * @param getSuppressedResult Returns the value to resolve with when a
   * `.catch()` handler suppresses the error.
   */
  private async withErrorHandlers<T>(
    getSuppressedResult: () => Awaited<T>,
    cb: () => T
  ): Promise<Awaited<T>> {
    try {
      return await cb();
    } catch (e) {
      // A .catch() handler replaces the default chain. If it returns
      // normally the error is suppressed; if it throws, the error propagates.
      // It sees what the command handler threw, not the wrapper.
      const catchHandler = this.resolveCatchHandler();
      if (catchHandler) {
        const reported = e instanceof HandlerExecutionError ? e.cause : e;
        await catchHandler(reported, {
          cli: this.resolveTargetCommand() as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>,
          exit: (c) => {
            if (typeof process !== 'undefined') process.exit(c);
          },
          renderDefaultHelp: () =>
            formatHelp(this as AnyInternalCLI, this.getDisabledBuiltinKeys()),
        });
        return getSuppressedResult();
      }

      this.runErrorHandlers(e);
      throw e;
    }
  }

  /**
   * Runs the error handler chain until one handler accepts the error.
   * A handler passes an error on by re-throwing it.
   *
   * @returns true when a handler accepted the error.
   */
  private runErrorHandlers(e: unknown): boolean {
    for (const handler of this.registeredErrorHandlers) {
      try {
        handler(e, {
          exit: (c) => {
            if (typeof process !== 'undefined') process.exit(c);
          },
        });
        return true;
      } catch {
        // Not handled, try the next handler
      }
    }
    return false;
  }

  errorHandler(
    handler: ErrorHandler
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    this.registeredErrorHandlers.unshift(handler);
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  withPromptProvider(
    provider: PromptProvider
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    if (!provider.prompt && !provider.promptBatch) {
      throw new Error(
        "Prompt provider must implement at least one of 'prompt' or 'promptBatch'"
      );
    }
    this.registeredPromptProviders.push(provider);
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  group(
    labelOrConfigObject:
      | string
      | { label: string; keys: (keyof TArgs)[]; sortOrder?: number },
    keys?: (keyof TArgs)[]
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    const config =
      typeof labelOrConfigObject === 'object'
        ? labelOrConfigObject
        : {
            label: labelOrConfigObject,
            keys: keys as (keyof TArgs)[],
          };

    if (!config.keys) {
      throw new Error('keys must be provided when calling `group`.');
    }

    this.registeredOptionGroups.push({
      ...config,
      sortOrder:
        config.sortOrder ?? Object.keys(this.registeredOptionGroups).length,
    });
    return this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  }

  config(
    provider: ConfigurationFiles.ConfigProviderRegistration<TArgs>
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  config(
    provider: ConfigurationFiles.ConfigProviderRegistration<TArgs>,
    options: { default?: ConfigurationFiles.DefaultConfig<string | URL> }
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  config<
    C extends new (
      opts: any
    ) => ConfigurationFiles.ConfigProviderRegistration<TArgs>,
  >(
    ctor: C,
    options: ConstructorParameters<C>[0] & {
      default?: ConfigurationFiles.DefaultConfig<
        InstanceType<C> extends readonly (infer P)[]
          ? ConfigurationFiles.ExtractLocation<P>
          : ConfigurationFiles.ExtractLocation<InstanceType<C>>
      >;
    }
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>;
  config<
    C extends new (
      opts: any
    ) => ConfigurationFiles.ConfigProviderRegistration<TArgs>,
  >(
    providerOrCtor: ConfigurationFiles.ConfigProviderRegistration<TArgs> | C,
    options?: ConstructorParameters<C>[0] & {
      default?: ConfigurationFiles.DefaultConfig<
        InstanceType<C> extends readonly (infer P)[]
          ? ConfigurationFiles.ExtractLocation<P>
          : ConfigurationFiles.ExtractLocation<InstanceType<C>>
      >;
    }
  ): CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders> {
    if (options !== undefined) {
      this.parser.config(providerOrCtor as any, options);
    } else {
      this.parser.config(
        providerOrCtor as ConfigurationFiles.ConfigProviderRegistration<any>
      );
    }
    return this as unknown as CLI<
      TArgs,
      THandlerReturn,
      TChildren,
      TParent,
      TProviders
    >;
  }

  /**
   * @deprecated Prefer `getCommandContext(cli).updateConfig(...)`. Retained
   * as a thin wrapper so existing handlers keep working while callers
   * migrate to the context-scoped form.
   */
  async updateConfig(values: Partial<TArgs>): Promise<void>;
  async updateConfig(
    updater: ConfigurationFiles.ConfigUpdater<TArgs>
  ): Promise<void>;
  async updateConfig(
    valuesOrUpdater:
      | Partial<TArgs>
      | ConfigurationFiles.ConfigUpdater<TArgs>
  ): Promise<void> {
    // Route through the running command's context so writes use the same
    // provenance/default-path resolution as `ctx.updateConfig`. Must be
    // called inside a handler — `getCommandContext` will throw otherwise,
    // which matches the old behavior when no parser state was available.
    return getCommandContext(
      this as unknown as CLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>
    ).updateConfig(valuesOrUpdater as any);
  }

  /**
   * Parses argv and executes the CLI.
   *
   * Execution proceeds in two phases:
   *
   * **Discovery loop** (per command level): builder → parse (non-strict,
   * no validation) → merge → middleware → init hooks → find next
   * subcommand in unmatched tokens → repeat.
   *
   * **Final parse + execution**: parse (with validation, seeded with
   * accumulated args) → help/version check → handler. Middleware that
   * already ran during discovery is skipped.
   *
   * @param args argv. Defaults to process.argv.slice(2)
   * @returns Promise that resolves when the handler completes.
   */
  forge = (
    args: string[] = typeof process !== 'undefined' ? hideBin(process.argv) : []
  ) => {
    // A filtering $0 default swaps in a narrowed parser for this run.
    // Restore the root's own state so the next run starts from it.
    const rootParser = this.parser;
    const deferDefaultBuilder = this.builderIsFrom$0Alias;
    return this.forgeOnce(args).finally(() => {
      this.parser = rootParser;
      this.builderIsFrom$0Alias = deferDefaultBuilder;
    });
  };

  private forgeOnce = (args: string[]) => {
    // Accumulates parsed values across command levels.
    const mergedArgs: any = {};

    // The most complete args parsed so far. Returned when a `.catch()`
    // handler suppresses an error.
    let latestArgs: any = mergedArgs;
    const getLatestArgs = () => latestArgs as TArgs;
    return this.withErrorHandlers(getLatestArgs, async () => {
      let argv: TArgs & { help?: boolean; version?: boolean };
      let validationFailedError: ValidationFailedError<TArgs> | undefined;

      // `commandChain` is mutated during the discovery loop (subcommand
      // names are pushed as they are matched). Clear it at the start of
      // every forge() call so a CLI instance can be invoked multiple
      // times — e.g. in a long-running server or a test that exercises
      // several command paths — without walking a stale chain on the
      // second call. Other per-call state (unmatched tokens, parsed
      // argv) is already local to this closure.
      this.commandChain = [];

      // Run root builder (may register options, init hooks, commands).
      // If the builder came from a $0 alias, skip it here — we defer
      // running it until the discovery loop confirms no explicit
      // subcommand was given, so it doesn't double-run when the
      // command is invoked by name.
      if (!this.builderIsFrom$0Alias) {
        this.configuration?.builder?.(this as any);
      }

      // Merge helper: accumulate defined values without overwriting
      const mergeNew = (target: any, source: any) => {
        for (const [key, value] of Object.entries(source)) {
          if (
            key !== 'unmatched' &&
            value !== undefined &&
            target[key] === undefined
          ) {
            target[key] = value;
          }
        }
      };

      // Check if this is a completion request — enable lenient parsing
      // so incomplete argv (e.g. `--env ""`) doesn't throw.
      const isCompletionRequest =
        this._completionEnabled &&
        args.some(
          (a) => a === '--get-completions' || a === '--getCompletions'
        );

      // Iterative command discovery with init hooks.
      // Each level: non-strict parse filtered args → run middleware
      // → run init hooks → find next command in unmatched tokens
      // → filter down. Builders stay lazy.
      let currentArgs = [...args];
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      let currentCmd: AnyInternalCLI = this;
      const executedMiddleware = new Set<(args: any) => void>();

      // The parser for the deepest command entered so far. A command that
      // filters its inheritance gets a filtered copy, so the parent's parser
      // never loses options.
      let activeParser: ArgvParser<any> = this.parser;

      // Narrows `activeParser` and `mergedArgs` to what `cmd` inherits.
      const applyInheritance = (cmd: AnyInternalCLI) => {
        if (!cmd.filtersInheritance()) {
          return;
        }
        activeParser = activeParser.pick(
          Object.keys(activeParser.configuredOptions).filter((key) =>
            cmd.inherits(key)
          )
        );
        for (const key of Object.keys(mergedArgs)) {
          if (!cmd.inherits(key)) {
            delete mergedArgs[key];
          }
        }
      };

      // A copy of `record` whose plain objects and arrays are new, so a
      // parse seeded with it can't write into `mergedArgs`. Dot-notation
      // flags change a seeded object in place. Each original maps to one
      // copy, so a value that refers to itself is copied once.
      const detach = (record: Record<string, unknown>) => {
        const copies = new Map<object, unknown>();
        const copy = (value: unknown): unknown => {
          if (value === null || typeof value !== 'object') {
            return value;
          }
          const isArray = Array.isArray(value);
          if (!isArray && Object.getPrototypeOf(value) !== Object.prototype) {
            return value;
          }
          if (copies.has(value)) {
            return copies.get(value);
          }
          const target: Record<string, unknown> | unknown[] = isArray ? [] : {};
          copies.set(value, target);
          for (const [key, item] of Object.entries(value)) {
            (target as Record<string, unknown>)[key] = copy(item);
          }
          return target;
        };
        return copy(record) as Record<string, unknown>;
      };

      // The command registered on `currentCmd` that `token` names, if any.
      const commandFor = (token: string): AnyInternalCLI | undefined => {
        const cmd = token.startsWith('-')
          ? undefined
          : currentCmd.registeredCommands[token];
        return cmd?.configuration ? cmd : undefined;
      };

      // A clone of `parser` for a non-strict, unvalidated discovery parse.
      const discoveryParser = (
        parser: ArgvParser<any>,
        unmatchedParser: ParserOptions<any>['unmatchedParser'] = () => false,
        lenient = isCompletionRequest,
        normalize = true,
        recordUnmatchedOrigins = true
      ) =>
        parser.clone({
          ...parser.options,
          unmatchedParser,
          strict: false,
          validate: false,
          lenient,
          normalize,
          recordUnmatchedOrigins,
        });

      // A clone of `parser` for a side read that must not replace the
      // short-flag group origins this level's own read recorded.
      const sideParser = (parser: ArgvParser<any>, lenient: boolean) =>
        discoveryParser(parser, () => false, lenient, true, false);

      // Whether `currentArgs` names a command registered on `currentCmd`.
      const namesCommand = () => {
        let found = false;
        discoveryParser(
          activeParser,
          (arg) => (found ||= !!commandFor(arg)),
          true
        ).parse(currentArgs, detach(mergedArgs));
        return found;
      };

      // Parses this level's tokens with `parser`, seeded with `seed`, and
      // stops at the first command. The unmatchedParser intercepts the
      // command token before positional matching can greedily consume it,
      // and takes every token after it. Those tokens go to the command's
      // level unparsed, so the command, or a filtering command below it,
      // reads them with its own options.
      //
      // The tokens after the command are also read here with the options
      // the command inherits, so this level's middleware and init hooks see
      // them. Both reads leave out env, config and default values, and
      // `filler` adds them once both are done, so the result matches a
      // single parse of the whole argv. Parent positionals the second read
      // fills come back in `pending`, because the command's level reads
      // their tokens again.
      const parseLevel = (
        parser: ArgvParser<any>,
        seed: Record<string, unknown>,
        filler: ArgvParser<any> = parser
      ) => {
        let discovered: string | undefined;
        let rest: string[] = [];
        const own = discoveryParser(
          parser,
          (arg, tokens) => {
            if (discovered) {
              return false;
            }
            // An unknown flag takes the plain tokens after it as values. A
            // command among them still ends this level, so the tokens after
            // it reach the command unparsed.
            if (arg.startsWith('-')) {
              const end = tokens.findIndex((token) => token.startsWith('-'));
              const index = tokens
                .slice(0, end === -1 ? undefined : end)
                .findIndex((token) => !!commandFor(token));
              if (index !== -1) {
                discovered = tokens[index];
                rest = tokens.splice(index).slice(1);
              }
              return false;
            }
            if (!commandFor(arg)) {
              return false;
            }
            discovered = arg;
            rest = tokens.splice(0);
            return true;
          },
          isCompletionRequest,
          false
        ).parse(currentArgs, seed) as Record<string, any>;
        const cmd = discovered
          ? currentCmd.registeredCommands[discovered]
          : undefined;
        const inherited = cmd
          ? Object.keys(parser.configuredOptions).filter((key) =>
              cmd.inherits(key)
            )
          : [];
        const read = cmd
          ? (discoveryParser(
              parser.pick(inherited),
              () => false,
              true,
              false,
              false
            ).parse(rest, own) as Record<string, any>)
          : own;
        const parsed: Record<string, any> = {
          ...sideParser(filler, isCompletionRequest).parse([], read),
          unmatched: own.unmatched,
        };
        const pending = new Set<string>(
          inherited.filter(
            (key) =>
              parser.configuredOptions[key]?.positional &&
              own[key] === undefined &&
              parsed[key] !== undefined
          )
        );
        return { parsed, discovered, rest, pending };
      };

      // Values in `mergedArgs` for parent positionals that a level filled
      // from a default or from tokens after its command, as the level
      // parsed them. The next level reads those tokens again, and its values
      // replace these unless middleware has changed them. A positional the
      // next level leaves unset is cleared, because its token was a command.
      let provisional = new Map<string, unknown>();

      // A copy of `value` that a later in-place change to it can't reach.
      const snapshot = (value: unknown) =>
        Array.isArray(value) ? [...value] : value;

      // Whether `value` still holds what `snap` recorded.
      const unchanged = (value: unknown, snap: unknown) =>
        Array.isArray(value) && Array.isArray(snap)
          ? value.length === snap.length &&
            value.every((item, i) => item === snap[i])
          : value === snap;

      while (true) {
        // Non-strict parse to get current arg values for init hooks.
        // Seeded with mergedArgs so required options parsed at earlier
        // levels satisfy validation.
        // A filtering $0 default runs when no command is named, and then
        // it owns this level's tokens. This level's own env, config and
        // default values still reach its middleware and init hooks, and
        // entering the default filters them out.
        const defaultCmd = currentCmd.builderIsFrom$0Alias
          ? currentCmd.registeredCommands['$0']
          : undefined;
        const levelParser =
          defaultCmd?.filtersInheritance() && !namesCommand()
            ? activeParser.pick(
                Object.keys(activeParser.configuredOptions).filter((key) =>
                  defaultCmd.inherits(key)
                )
              )
            : activeParser;
        // Await only for async config defaults, so forge() stays
        // synchronous up to the handler otherwise.
        const pendingDefaults = levelParser.resolveConfigDefaults();
        if (pendingDefaults) await pendingDefaults;
        // Provisional values stay out of the seed, so this level fills
        // those positionals from its own tokens.
        const seed = detach(
          Object.fromEntries(
            Object.entries(mergedArgs).filter(([key]) => !provisional.has(key))
          )
        );
        let { parsed, discovered, rest, pending } = parseLevel(
          levelParser,
          seed,
          activeParser
        );

        mergeNew(mergedArgs, parsed);
        for (const [key, snap] of provisional) {
          if (!unchanged(mergedArgs[key], snap)) {
            continue;
          }
          if (parsed[key] === undefined) {
            delete mergedArgs[key];
          } else {
            mergedArgs[key] = parsed[key];
          }
        }
        const beforeMiddleware = Object.fromEntries(
          Object.entries(mergedArgs).map(([key, value]) => [
            key,
            snapshot(value),
          ])
        );

        // Run middleware for this command level before init hooks,
        // so init hooks can see middleware-transformed args.
        for (const mw of currentCmd.registeredMiddleware) {
          if (!executedMiddleware.has(mw)) {
            executedMiddleware.add(mw);
            const result = await mw(mergedArgs);
            if (result !== void 0 && typeof result === 'object') {
              Object.assign(mergedArgs, result);
            }
          }
        }

        // Run init hooks with the full accumulated args
        for (const hook of currentCmd.registeredInitHooks) {
          await hook(currentCmd as any, mergedArgs);
        }

        // Init hooks may register commands the parse couldn't intercept.
        // Parse the level again when one turns up, so the tokens after it
        // reach its level unparsed.
        if (
          !discovered &&
          (parsed.unmatched as string[]).some((token) => !!commandFor(token))
        ) {
          ({ parsed, discovered, rest, pending } = parseLevel(
            activeParser,
            seed
          ));
          mergeNew(mergedArgs, parsed);
        }
        provisional = new Map(
          [...pending]
            .filter((key) => key in mergedArgs)
            .map((key) => [
              key,
              key in beforeMiddleware
                ? beforeMiddleware[key]
                : snapshot(mergedArgs[key]),
            ])
        );

        let nextArgs: string[] = [...(parsed.unmatched ?? []), ...rest];
        let nextKey = discovered;
        if (!nextKey) {
          // A command registered by an init hook that the parse didn't
          // intercept, such as one written after a flag's values.
          const index = nextArgs.findIndex((token) => !!commandFor(token));
          if (index !== -1) {
            nextKey = nextArgs[index];
            nextArgs = nextArgs.filter((_, i) => i !== index);
          }
        }

        if (nextKey) {
          const nextCmd = currentCmd.registeredCommands[nextKey];
          applyInheritance(nextCmd);
          nextCmd.parser = activeParser;
          nextCmd.configuration?.builder?.(nextCmd as any);
          this.commandChain.push(nextKey);
          // An explicit subcommand was found — the $0 default path
          // won't be taken, so clear the deferred builder flag.
          currentCmd.builderIsFrom$0Alias = false;
          currentArgs = nextArgs;
          currentCmd = nextCmd;
          continue;
        }

        currentArgs = nextArgs;
        if (!currentCmd.builderIsFrom$0Alias) {
          break;
        }
        // No explicit subcommand was found, so the $0 command runs. Its
        // builder replaced this level's builder; run it now so its options
        // (e.g. positionals) get registered, then re-run the loop
        // iteration so they participate in parsing.
        currentCmd.builderIsFrom$0Alias = false; // only run once
        if (defaultCmd) {
          applyInheritance(defaultCmd);
        }
        currentCmd.parser = activeParser;
        currentCmd.configuration?.builder?.(currentCmd as any);
      }
      // All builders and init hooks have run. The parser now has
      // all options registered.

      // If this is a completion request, resolve completions now
      // (after discovery so subcommand builders have run) but before
      // the strict final parse.
      if (isCompletionRequest) {
        const completionArgv = args.filter(
          (a) => a !== '--get-completions' && a !== '--getCompletions'
        );
        const { resolveCompletions } = await import(
          './resolve-completions.js'
        );
        const completions = await resolveCompletions({
          rootCLI: this,
          argv: completionArgv,
        });
        for (const c of completions) {
          console.log(c);
        }
        return mergedArgs as TArgs;
      }

      // Parse the remaining unmatched tokens
      // seeded with the accumulated values from the discovery loop.
      // The alreadyParsed values ensure proper required-option
      // validation and prevent positional re-consumption.

      // Prompt for missing option values before final validation.
      // Collect prompt providers from the full command chain.
      const allPromptProviders: PromptProvider[] = [
        ...this.registeredPromptProviders,
      ];
      const allPromptConfigs = new Map(this.promptConfigs);
      {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        let walkCmd: AnyInternalCLI = this;
        for (const command of this.commandChain) {
          walkCmd = walkCmd.registeredCommands[command];
          for (const p of walkCmd.registeredPromptProviders) {
            allPromptProviders.push(p);
          }
          for (const [k, v] of walkCmd.promptConfigs) {
            allPromptConfigs.set(k, v);
          }
        }
      }

      if (allPromptProviders.length > 0 || allPromptConfigs.size > 0) {
        const promptedValues = await resolvePrompts({
          configuredOptions: activeParser.configuredOptions as Record<
            string,
            any
          >,
          configuredImplies: activeParser.configuredImplies,
          promptConfigs: allPromptConfigs,
          providers: allPromptProviders,
          currentArgs: mergedArgs,
        });

        // Inject prompted values into accumulated args
        for (const [key, value] of Object.entries(promptedValues)) {
          if (value !== undefined) {
            mergedArgs[key] = value;
          }
        }
      }

      const pendingDefaults = activeParser.resolveConfigDefaults();
      if (pendingDefaults) await pendingDefaults;
      try {
        argv = activeParser
          .clone({
            ...activeParser.options,
            unmatchedParser: () => false,
          })
          .parse(currentArgs, mergedArgs) as any;
      } catch (e) {
        if (e instanceof ValidationFailedError) {
          argv = e.partialArgV as any;
          validationFailedError = e;
        } else {
          throw e;
        }
      }
      latestArgs = argv;

      // Collect all providers from the command chain (root → subcommands)
      const allProviders = this.collectProviders();
      const contextData: ForgeContextData = {
        args: argv as Record<string, unknown>,
        commandChain: [...this.commandChain],
        commandIdChain: this.collectCommandIdChain(),
        providers: new Map(),
        providerFactories: new Map(),
        handlerPhase: false,
        resolving: new Set(),
        updateConfig: (valuesOrUpdater) =>
          this.parser.updateConfig(valuesOrUpdater as any),
      };

      // Register providers into context
      for (const [key, reg] of allProviders) {
        if (reg.type === 'eager') {
          contextData.providers.set(key, reg.value);
        } else {
          contextData.providerFactories.set(key, {
            factory: reg.factory,
            lifetime: reg.lifetime,
          });
        }
      }

      const finalArgV = await contextStorage.run(contextData, async () => {
        contextData.handlerPhase = true;
        return this.runCommand(
          argv,
          args,
          executedMiddleware,
          validationFailedError
        );
      });
      return finalArgV as TArgs;
    });
  };

  getParser() {
    return this.parser.asReadonly();
  }

  /**
   * Whether this command sets `inherits` or `excludes`.
   */
  private filtersInheritance(): boolean {
    return (
      this._configuration?.inherits !== undefined ||
      this._configuration?.excludes !== undefined
    );
  }

  /**
   * Whether this command inherits the parent option or arg named `key`.
   */
  private inherits(key: string): boolean {
    if (ALWAYS_INHERITED.has(key)) return true;
    const { inherits, excludes } = this._configuration ?? {};
    if (inherits !== undefined) {
      return inherits !== false && inherits.includes(key);
    }
    return !excludes?.includes(key);
  }

  getSubcommands() {
    return this.registeredCommands as Readonly<Record<string, AnyInternalCLI>>;
  }

  private collectProviders(): Map<string, ProviderRegistration> {
    const result = new Map<string, ProviderRegistration>();
    // Start from root (this) and walk down the command chain
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let cmd: AnyInternalCLI = this;
    for (const [key, reg] of cmd.registeredProviders) {
      result.set(key, reg);
    }
    for (const name of this.commandChain) {
      cmd = cmd.registeredCommands[name];
      if (cmd) {
        for (const [key, reg] of cmd.registeredProviders) {
          result.set(key, reg); // child overrides parent
        }
      }
    }
    return result;
  }

  /**
   * Walks the command chain from root (this) down to the running command
   * and collects each instance's `commandId`. Populates
   * `ForgeContextData.commandIdChain` so `getCommandContext(cli)` can
   * validate at runtime that the CLI passed as a type witness is any
   * command on the active chain.
   */
  private collectCommandIdChain(): string[] {
    const ids: string[] = [this.commandId];
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let cmd: AnyInternalCLI = this;
    for (const name of this.commandChain) {
      const next = cmd.registeredCommands[name];
      if (!next) break;
      cmd = next;
      ids.push(cmd.commandId);
    }
    return ids;
  }

  clone() {
    const clone = new InternalCLI<TArgs, THandlerReturn, TChildren, TParent, TProviders>(
      this.name
    );
    // Propagate the commandId so the clone still validates against any
    // original CLI reference the user passes to `getCommandContext()`.
    // A clone conceptually represents the same command — just a private
    // mutable copy — so it keeps the original's identity.
    (clone as { commandId: string }).commandId = this.commandId;
    clone.parser = this.parser.clone(clone.parser.options) as any;
    if (this.configuration) {
      clone.withRootCommandConfiguration(this.configuration);
    }
    clone.registeredCommands = {};
    for (const command in this.registeredCommands ?? {}) {
      clone.command(this.registeredCommands[command].clone() as any);
    }
    clone.registeredProviders = new Map(this.registeredProviders);
    clone.commandChain = [...this.commandChain];
    clone.requiresCommand = this.requiresCommand;
    clone.registeredPromptProviders = [...this.registeredPromptProviders];
    clone.promptConfigs = new Map(this.promptConfigs);
    clone.completionCallback = this.completionCallback;
    clone.completionConfigs = new Map(this.completionConfigs);
    clone._completionEnabled = this._completionEnabled;
    clone._helpEnabled = this._helpEnabled;
    clone._helpCallback = this._helpCallback;
    clone._versionEnabled = this._versionEnabled;
    clone._versionCallback = this._versionCallback;
    clone._versionOverride = this._versionOverride;
    clone._catchHandler = this._catchHandler;

    // Keep the parent so inherited help, version and catch settings still
    // resolve. Child clones are re-parented to `clone` by `command()` above.
    clone._parent = this._parent;
    return clone;
  }
}
