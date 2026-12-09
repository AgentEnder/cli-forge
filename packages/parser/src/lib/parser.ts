import {
  ConfigurationDocSection,
  DefaultConfig,
  ExtractLocation,
} from './config-files/configuration-loader';
import {
  AggregateConfigProvider,
  ConfigProviderRegistration,
  ConfigUpdater,
  ProviderEntry,
  isAggregateConfigProvider,
  resolveProviderDefaults,
} from './config-files/aggregate-config-provider';
import { hideBin } from './helpers';
import {
  LocalizationDictionary,
  LocalizationFunction,
  detectLocale,
  resolveLocalizedText,
} from './localization';
import {
  ArrayOptionConfig,
  BooleanOptionConfig,
  Internal,
  InternalOptionConfig,
  NumberOptionConfig,
  ObjectOptionConfig,
  OptionConfig,
  StringOptionConfig,
  UnknownOptionConfig,
  isObjectOptionConfig,
  supportsNegation,
} from './option-types';
import { CommonOptionConfig } from './option-types/common';
import {
  OptionConfigToType,
  ResolveProperties,
} from './option-types/option-config-to-type';
import {
  MakeUndefinedPropertiesOptional,
  WithOptional,
} from './option-types/type-resolution';
import { OneOfOptionConfig } from './option-types/one-of';
import { parserMap } from './parsers/parser-map';
import { NoValueError, Parser, ParserContext } from './parsers/typings';
import {
  fromCamelCaseToDashed,
  fromDashedToCamelCase,
  getEnvKey,
} from './utils/case-transformations';
import { getEnvironmentProvider } from './environment-provider';
import { isFlag, isNextFlag, readArgKeys } from './utils/flags';
import { getConfiguredOptionKey } from './utils/get-configured-key';
import { readDefaultValue } from './utils/read-default-value';
import { calculateSuggestedString } from './suggested-string';

/**
 * Defines the option configuration passed to {@link ArgvParser.env}.
 */
export type EnvOptionConfig = {
  prefix?: string;
  reflect?: boolean;
  populate?: boolean;
};

type RegistrationLocation<R> = R extends readonly (infer P)[]
  ? ExtractLocation<P>
  : ExtractLocation<R>;

/**
 * Base type for parsed arguments.
 */
export type ParsedArgs<T = never> = [T] extends [never]
  ? {
      /**
       * Contains any unmatched arguments as originally passed to the parser.
       */
      unmatched: string[];

      /**
       * Contains any arguments passed after `--`, which halts parsing of flags.
       */
      '--'?: string[];
    }
  : {
      /**
       * Contains any unmatched arguments as originally passed to the parser.
       */
      unmatched: string[];

      /**
       * Contains any arguments passed after `--`, which halts parsing of flags.
       */
      '--'?: string[];
    } & T;

/**
 * The individual checks strict mode performs. Each can be toggled on its own by
 * passing an object to `strict`.
 */
export type StrictOptions = {
  /**
   * Reject unmatched tokens starting with `-`, e.g. `--bar` when no `bar`
   * option is declared. Raises {@link UnknownOptionError}.
   */
  unknownOptions?: boolean;
  /**
   * Reject unmatched bare tokens, including typoed subcommand names. Raises
   * {@link UnknownArgumentError}.
   */
  unknownArguments?: boolean;
  /**
   * Reject short-flag groups where some characters resolved to options and some
   * did not, e.g. `-fx` when `f` is declared but `x` is not. Raises
   * {@link UnknownOptionError} for each unresolved character.
   *
   * Kept separate from `unknownOptions` because a partial group has already
   * *applied* the values of the characters that did resolve, and because a CLI
   * that runs non-strict overall still benefits from this check — non-strict is
   * exactly the mode where a partial group corrupts silently.
   */
  partialShortFlagGroups?: boolean;
};

/**
 * Why an entry landed in `unmatched`, recorded while parsing so validation can
 * name the token it was typed in. Aligned with `unmatched` by position, so two
 * occurrences of the same character keep separate origins.
 */
type UnmatchedOrigin = {
  /** The value pushed into `unmatched`. */
  value: string;
  /** The argv token that produced it. */
  token: string;
  kind: 'partial-short-flag-group';
};

const ALL_STRICT_CHECKS: Required<StrictOptions> = {
  unknownOptions: true,
  unknownArguments: true,
  partialShortFlagGroups: true,
};

function resolveStrictOptions(
  strict: boolean | StrictOptions
): Required<StrictOptions> {
  if (typeof strict === 'boolean') {
    return strict
      ? { ...ALL_STRICT_CHECKS }
      : {
          unknownOptions: false,
          unknownArguments: false,
          partialShortFlagGroups: false,
        };
  }
  return { ...ALL_STRICT_CHECKS, ...strict };
}

/**
 * Extra options for the parser
 */
export type ParserOptions<T extends ParsedArgs = ParsedArgs> = {
  /**
   * Can be used to implement custom parser types.
   */
  extraParsers?: Record<string, Parser<any>>;

  /**
   * Can be used to implement custom handling for unmatched arguments.
   * This runs before positional arguments would be matched, allowing it to intercept
   * values that would otherwise be consumed as positionals (e.g. for subcommand parsing).
   * @returns true if the argument was handled, false if it was not
   */
  unmatchedParser?: (
    arg: string,
    tokens: string[],
    parser: ArgvParser<T>
  ) => boolean;

  /**
   * When set to true, throws a validation error if any unmatched arguments are encountered.
   * Unmatched arguments are those that don't match any configured option or positional argument.
   *
   * Pass a {@link StrictOptions} object to enable strict mode but opt out of
   * individual checks, e.g. `{ unknownArguments: false }` for "strict, except
   * stray positionals".
   */
  strict?: boolean | StrictOptions;

  /**
   * When set to false, skips validation (required checks, choices, conflicts, etc.)
   * while still normalizing options (defaults, env vars, coercion). Useful for
   * best-effort discovery parsing. Defaults to true.
   */
  validate?: boolean;

  /**
   * When set to true (default), automatically allows options to be used with both camelCase and dashed formats.
   * For example, an option named "someFlag" will accept both --someFlag and --some-flag.
   * Set to false to disable this automatic aliasing behavior.
   */
  stripDashed?: boolean;

  /**
   * When set to true, suppresses parse-time errors such as missing values
   * for options (e.g. `--port` with no following token). Instead of throwing,
   * the option is silently skipped. Useful for completion resolution where
   * the argv is intentionally incomplete.
   */
  lenient?: boolean;

  /**
   * When set to false, and `validate` is false, the parse result holds only
   * what the tokens and `alreadyParsed` set: no env vars, config values or
   * defaults are filled in. Pass that result as `alreadyParsed` to a later
   * parse to continue reading the same argv. Defaults to true.
   */
  normalize?: boolean;

  /**
   * When set to false, a parse leaves the short-flag group origins it shares
   * with related parsers as they were, so a side read of part of the argv
   * doesn't replace what the main read recorded. Defaults to true.
   */
  recordUnmatchedOrigins?: boolean;
};

export interface ReadonlyArgvParser<TArgs extends ParsedArgs> {
  configuredOptions: Readonly<{ [key in keyof TArgs]: InternalOptionConfig }>;
  configuredPositionals: readonly Readonly<InternalOptionConfig>[];
  options: Readonly<Required<ParserOptions<TArgs>>>;
  /**
   * Gets the display key for an option, which may be localized.
   * @param key The storage key
   * @returns The localized display key, or the original key if not localized
   */
  getDisplayKey(key: string): string;
  /**
   * Gets the localization dictionary if configured.
   * @returns The localization dictionary, or undefined if not configured
   */
  getLocalizationDictionary(): LocalizationDictionary | undefined;
  /**
   * Gets documentation sections for all configured configuration providers.
   * @returns An array of documentation sections, one per provider that implements describeConfig.
   */
  getConfigurationDocs(): ConfigurationDocSection[];
  /**
   * Returns the environment variable configuration for this parser, used by documentation generation.
   */
  getEnvInfo(): { prefix?: string; enabled: boolean };
  updateConfig(values: Partial<TArgs>): Promise<void>;
  updateConfig(updater: ConfigUpdater<TArgs>): Promise<void>;
}

/**
 * The main parser class. This class is used to configure and parse arguments.
 *
 * {@link parser} is a small helper function to create a new parser instance.
 */
export class ArgvParser<
  TArgs extends ParsedArgs = {
    unmatched: string[];
  }
> implements ReadonlyArgvParser<TArgs>
{
  /**
   * The configured options for the parser.
   */
  configuredOptions: { [key in keyof TArgs]: InternalOptionConfig };

  /**
   * The configured positional arguments for the parser
   */
  configuredPositionals: InternalOptionConfig[];

  /**
   * The configured conflicts for the parser. If an option is set, and a conflicting option is also set, an error will be thrown.
   */
  configuredConflicts: Record<string, Set<string>> = {};

  /**
   * The configured implies for the parser. If an option is set, the implied option must also be set.
   */
  configuredImplies: Record<string, Set<string>> = {};

  /**
   * The configuration for the parser itself
   */
  options: Required<ParserOptions<TArgs>>;

  /**
   * The parsers used to parse individual option types.
   */
  parserMap: Record<string, Parser<any>>;

  private configuredConfigurationProviders: ProviderEntry<TArgs>[] = [];

  /**
   * Provenance for the unmatched entries the last parse produced, in the order
   * they were reported, so validation can say which group token an unknown
   * character such as `-c` was typed in.
   *
   * Shared by reference with parsers produced by {@link clone}, and rewritten
   * in place by every parse: consumers like cli-forge re-feed leftover
   * unmatched tokens into a second parse, and `-c` on its own no longer knows
   * where it came from.
   */
  private shortFlagGroupOrigins: UnmatchedOrigin[] = [];

  /**
   * If set, options can be populated from environment variables of the form `${envPrefix}_${optionName}`.
   */
  private envPrefix?: string;
  private shouldReadFromEnv?: boolean;
  private shouldReflectEnv?: boolean;

  /**
   * Localization dictionary for translating option keys and other text.
   */
  private localizationDictionary?: LocalizationDictionary;
  private localizationLocale?: string;
  private localizationFunction?: LocalizationFunction;

  /**
   * Creates a new parser. Normally using {@link parser} is preferred.
   * @param options
   */
  constructor(options?: ParserOptions<TArgs>) {
    this.configuredOptions = {} as Record<keyof TArgs, InternalOptionConfig>;
    this.configuredPositionals = [];
    this.options = {
      extraParsers: {},
      unmatchedParser: () => false,
      strict: false,
      stripDashed: true,
      validate: true,
      lenient: false,
      normalize: true,
      recordUnmatchedOrigins: true,
      ...options,
    } as Required<ParserOptions<TArgs>>;
    this.parserMap = {
      ...parserMap,
      ...this.options.extraParsers,
    };
  }

  /**
   * Registers a new option with the parser.
   * @param name The name of the option
   * @param config The configuration for the option. See {@link UnknownOptionConfig}
   * @returns Updated parser instance with the new option registered.
   */
  // Object option overload - must come first for proper contextual typing
  // Uses direct ObjectOptionConfig type (not `extends`) to ensure TypeScript
  // infers TProps from `properties` BEFORE evaluating the coerce callback type
  //
  // The return type uses a conditional to check if TCoerce is unknown (no coerce
  // function provided) or a specific type (coerce function provided). This avoids
  // relying on InferCoerce which has issues with optional coerce properties.
  option<
    TOption extends string,
    TCoerce,
    const TProps extends Record<string, { type: string }>
  >(
    name: TOption,
    config: ObjectOptionConfig<TCoerce, TProps>
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: WithOptional<
          unknown extends TCoerce ? ResolveProperties<TProps> : TCoerce,
          ObjectOptionConfig<TCoerce, TProps>
        >;
      }>
  >;
  // String option overload
  option<
    TOption extends string,
    const TConfig extends StringOptionConfig<any, any>
  >(
    name: TOption,
    config: TConfig
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: OptionConfigToType<TConfig>;
      }>
  >;
  // Number option overload
  option<
    TOption extends string,
    const TConfig extends NumberOptionConfig<any, any>
  >(
    name: TOption,
    config: TConfig
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: OptionConfigToType<TConfig>;
      }>
  >;
  // Boolean option overload
  option<
    TOption extends string,
    const TConfig extends BooleanOptionConfig<any, any>
  >(
    name: TOption,
    config: TConfig
  ): ArgvParser<
    TArgs & {
      [key in TOption]: OptionConfigToType<TConfig>;
    }
  >;
  // Array option overload
  option<
    TOption extends string,
    const TConfig extends ArrayOptionConfig<any, any>
  >(
    name: TOption,
    config: TConfig
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: OptionConfigToType<TConfig>;
      }>
  >;
  // OneOf option overload
  option<TOption extends string, const TConfig extends OneOfOptionConfig<any>>(
    name: TOption,
    config: TConfig
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: OptionConfigToType<TConfig>;
      }>
  >;
  // Generic fallback overload
  option<
    TOption extends string,
    const TOptionConfig extends OptionConfig<any, any, any>
  >(
    name: TOption,
    config: TOptionConfig
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: OptionConfigToType<TOptionConfig>;
      }>
  >;
  // Implementation
  option(name: string, config: UnknownOptionConfig): ArgvParser<any> {
    const thisAsNewType = this as any as ArgvParser<any>;

    // Normalize the user-provided alias array (which may contain strings or
    // `{ name, hidden }` objects) into a flat list of alias names plus a
    // parallel list of aliases that should be omitted from help/docs.
    const aliasNames: string[] = [];
    const hiddenAliases: string[] = [];
    const userAliases = config.alias as
      | Array<string | { name: string; hidden?: boolean }>
      | undefined;
    if (userAliases) {
      for (const entry of userAliases) {
        if (typeof entry === 'string') {
          if (!aliasNames.includes(entry)) {
            aliasNames.push(entry);
          }
        } else if (entry && typeof entry.name === 'string') {
          if (!aliasNames.includes(entry.name)) {
            aliasNames.push(entry.name);
          }
          if (entry.hidden && !hiddenAliases.includes(entry.name)) {
            hiddenAliases.push(entry.name);
          }
        }
      }
    }

    const addAutoAlias = (alias: string) => {
      if (!aliasNames.includes(alias)) {
        aliasNames.push(alias);
      }
      if (!hiddenAliases.includes(alias)) {
        hiddenAliases.push(alias);
      }
    };

    // Support strip-dashed: add camelCase alias for dashed names
    if (this.options.stripDashed && name.includes('-')) {
      addAutoAlias(fromDashedToCamelCase(name));
    }

    // Support strip-dashed: add dashed alias for camelCase names
    // Check if the name has uppercase letters (camelCase)
    if (this.options.stripDashed && /[A-Z]/.test(name)) {
      addAutoAlias(fromCamelCaseToDashed(name));
    }

    // If localization is configured and the key has a localized version,
    // add it as an alias so both the default and localized names work
    const localizedName = this.localizedText(name);
    if (localizedName !== name) {
      addAutoAlias(localizedName);
    }

    const entry = {
      key: name,
      ...config,
      ...(aliasNames.length > 0 ? { alias: aliasNames } : { alias: undefined }),
      ...(hiddenAliases.length > 0 ? { hiddenAliases } : {}),
    } as InternalOptionConfig;
    if (!aliasNames.length) {
      delete (entry as { alias?: unknown }).alias;
    }

    thisAsNewType.configuredOptions[name] = entry;
    if (entry.positional) {
      thisAsNewType.configuredPositionals.push(entry);
    }

    return this as any;
  }

  /**
   * Registers a new positional argument with the parser.
   * @param name The name of the positional argument
   * @param config The configuration for the positional argument. See {@link UnknownOptionConfig}
   * @returns Updated parser instance with the new positional argument registered.
   */
  // Object option overload - must come first for proper contextual typing
  // Uses direct ObjectOptionConfig type (not `extends`) to ensure TypeScript
  // infers TProps from `properties` BEFORE evaluating the coerce callback type
  positional<
    TOption extends string,
    TCoerce,
    const TProps extends Record<string, { type: string }>
  >(
    name: TOption,
    config: ObjectOptionConfig<TCoerce, TProps>
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: WithOptional<
          unknown extends TCoerce ? ResolveProperties<TProps> : TCoerce,
          ObjectOptionConfig<TCoerce, TProps>
        >;
      }>
  >;
  // String option overload
  positional<
    TOption extends string,
    const TConfig extends StringOptionConfig<any, any>
  >(
    name: TOption,
    config: TConfig
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: OptionConfigToType<TConfig>;
      }>
  >;
  // Number option overload
  positional<
    TOption extends string,
    const TConfig extends NumberOptionConfig<any, any>
  >(
    name: TOption,
    config: TConfig
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: OptionConfigToType<TConfig>;
      }>
  >;
  // Boolean option overload
  positional<
    TOption extends string,
    const TConfig extends BooleanOptionConfig<any, any>
  >(
    name: TOption,
    config: TConfig
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: OptionConfigToType<TConfig>;
      }>
  >;
  // Array option overload
  positional<
    TOption extends string,
    const TConfig extends ArrayOptionConfig<any, any>
  >(
    name: TOption,
    config: TConfig
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: OptionConfigToType<TConfig>;
      }>
  >;
  // Generic fallback overload
  positional<
    TOption extends string,
    const TOptionConfig extends OptionConfig<any, any, any>
  >(
    name: TOption,
    config: TOptionConfig
  ): ArgvParser<
    TArgs &
      MakeUndefinedPropertiesOptional<{
        [key in TOption]: OptionConfigToType<TOptionConfig>;
      }>
  >;
  // Implementation
  positional(name: string, config: UnknownOptionConfig): ArgvParser<any> {
    return this.option(name, {
      ...config,
      positional: true,
    });
  }

  /**
   * Enables environment variable population for options.
   * @param envPrefix Prefix for environment variables. The full environment variable name will be `${envPrefix}_${optionName}`. A trailing `_` on the prefix is optional.
   */
  env(envPrefix?: string): typeof this;

  env(options: EnvOptionConfig): typeof this;

  env(a1: EnvOptionConfig | string | undefined) {
    if (typeof a1 === 'object') {
      this.envPrefix = a1.prefix;
      this.shouldReadFromEnv = a1.populate ?? true;
      this.shouldReflectEnv = a1.reflect ?? true;
      return this;
    }
    this.envPrefix = a1;
    this.shouldReadFromEnv = true;
    this.shouldReflectEnv = true;
    return this;
  }

  /**
   * Registers a configuration provider to read configuration from.
   * @param provider The configuration provider to register.
   */
  config(provider: ConfigProviderRegistration<TArgs>): this;
  /**
   * Registers a pre-built configuration provider with framework-level
   * metadata such as `default`. Use this overload with convenience
   * factories like {@link ConfigurationProviders.JsonFile} that return a
   * fully-constructed provider but still need to carry a `default` path.
   *
   * @param provider The configuration provider to register.
   * @param options Framework-level options (e.g. `default`).
   */
  config<R extends ConfigProviderRegistration<TArgs>>(
    provider: R,
    options: { default?: DefaultConfig<RegistrationLocation<R>> }
  ): this;
  /**
   * Registers a configuration provider by class and options.
   * Framework options like `default` are extracted and stored as metadata.
   *
   * @param ctor The provider class constructor.
   * @param options Constructor options merged with framework options (e.g., `default`).
   */
  config<C extends new (opts: any) => ConfigProviderRegistration<TArgs>>(
    ctor: C,
    options: ConstructorParameters<C>[0] & {
      default?: DefaultConfig<RegistrationLocation<InstanceType<C>>>;
    }
  ): this;
  config<C extends new (opts: any) => ConfigProviderRegistration<TArgs>>(
    providerOrCtor: ConfigProviderRegistration<TArgs> | C,
    options?:
      | { default?: DefaultConfig<any> }
      | (ConstructorParameters<C>[0] & {
          default?: DefaultConfig<RegistrationLocation<InstanceType<C>>>;
        })
  ): this {
    if (typeof providerOrCtor === 'function') {
      if (options === undefined) {
        throw new TypeError(
          'ArgvParser.config() requires `options` when registering a configuration provider by constructor.'
        );
      }

      // Constructor-based overload: extract framework opts, construct provider
      const { default: defaultConfig, ...providerOpts } = options as any;
      const provider = new providerOrCtor(providerOpts);
      this.registerConfigurationProviders(provider, {
        default: defaultConfig,
      });
    } else if (options !== undefined) {
      // Pre-built provider with framework metadata
      this.registerConfigurationProviders(providerOrCtor, {
        default: (options as { default?: DefaultConfig<any> }).default,
      });
    } else {
      this.registerConfigurationProviders(providerOrCtor);
    }
    return this;
  }

  private registerConfigurationProviders(
    providers: ConfigProviderRegistration<TArgs>,
    metadata?: { default?: DefaultConfig<any> }
  ) {
    const registrations = Array.isArray(providers) ? providers : [providers];

    // A `default` belongs to the whole registration. Grouping the providers
    // makes the default apply only when none of them resolves a file.
    if (metadata?.default != null && registrations.length > 1) {
      this.configuredConfigurationProviders.push({
        provider: new AggregateConfigProvider<TArgs>([...registrations]),
        ...metadata,
      });
      return;
    }

    for (let i = 0; i < registrations.length; i++) {
      this.configuredConfigurationProviders.push(
        i === 0 && metadata
          ? { provider: registrations[i], ...metadata }
          : { provider: registrations[i] }
      );
    }
  }

  /**
   * Resolves every registered config `default`. Parsing reads a provider's
   * default file when the provider finds no file of its own, and parsing is
   * synchronous, so await this before {@link parse} when any `default` is an
   * async function. Each `default` runs at most once.
   *
   * @returns A promise only when an async `default` is still pending.
   */
  resolveConfigDefaults(): Promise<void> | undefined {
    return resolveProviderDefaults(this.configuredConfigurationProviders);
  }

  /**
   * Places another parser's config providers ahead of this parser's own, so
   * they win when keys overlap. Entries this parser already has are skipped.
   * Entries are shared, so each `default` still resolves once.
   */
  inheritConfigProviders(from: ArgvParser<any>): this {
    const own = new Set(this.configuredConfigurationProviders);
    this.configuredConfigurationProviders = [
      ...from.configuredConfigurationProviders.filter((e) => !own.has(e)),
      ...this.configuredConfigurationProviders,
    ];
    return this;
  }

  /**
   * Updates configuration values by routing each key to the provider that owns it.
   * @param values Partial configuration to write.
   */
  async updateConfig(values: Partial<TArgs>): Promise<void>;
  /**
   * Updates configuration via an updater function that receives the current
   * merged config and mutates it in place via a proxy.
   * @param updater Function that receives the current config and mutates it.
   */
  async updateConfig(updater: ConfigUpdater<TArgs>): Promise<void>;
  async updateConfig(
    valuesOrUpdater: Partial<TArgs> | ConfigUpdater<TArgs>
  ): Promise<void> {
    await this.resolveConfigDefaults();

    // Load fresh on every write so ownership reflects the current directory
    // and the providers registered now, not those of an earlier call.
    const aggregate = new AggregateConfigProvider(
      this.configuredConfigurationProviders
    );
    aggregate.load(getEnvironmentProvider().cwd());
    if (typeof valuesOrUpdater === 'function') {
      return aggregate.updateConfig(valuesOrUpdater);
    }
    return aggregate.updateConfig(valuesOrUpdater);
  }

  /**
   * Sets up localization for option keys and other text.
   * When localization is enabled, option keys will be displayed in the specified locale,
   * but the default (non-localized) keys will still be accepted as aliases.
   *
   * @param dictionary The localization dictionary mapping keys to their translations
   * @param locale The target locale (defaults to system locale if not provided)
   * @returns The parser instance for chaining
   *
   * @example
   * ```ts
   * parser()
   *   .localize({
   *     name: { default: 'name', 'es-ES': 'nombre' },
   *     port: { default: 'port', 'es-ES': 'puerto' }
   *   }, 'es-ES')
   *   .option('name', { type: 'string' })
   *   .option('port', { type: 'number' });
   * ```
   */
  localize(dictionary: LocalizationDictionary, locale?: string): this;
  /**
   * Sets up localization using a custom function for translating keys.
   * This allows integration with existing localization libraries like i18next.
   *
   * @param fn A function that takes a key and returns its localized value
   * @returns The parser instance for chaining
   *
   * @example
   * ```ts
   * import i18next from 'i18next';
   *
   * parser()
   *   .localize((key) => i18next.t(key))
   *   .option('name', { type: 'string' })
   *   .option('port', { type: 'number' });
   * ```
   */
  localize(fn: LocalizationFunction): this;
  localize(
    dictionaryOrFn: LocalizationDictionary | LocalizationFunction,
    locale?: string
  ): this {
    if (typeof dictionaryOrFn === 'function') {
      this.localizationFunction = dictionaryOrFn;
      this.localizationDictionary = undefined;
      this.localizationLocale = undefined;
    } else {
      this.localizationDictionary = dictionaryOrFn;
      this.localizationLocale = locale ?? detectLocale();
      this.localizationFunction = undefined;
    }
    return this;
  }

  /**
   * Resolves a key to its localized text value.
   * If no localization is configured, returns the key as-is.
   * @param key The key to localize
   * @returns The localized text, or the original key if not found
   */
  private localizedText(key: string): string {
    if (this.localizationFunction) {
      return this.localizationFunction(key);
    }
    return resolveLocalizedText(
      key,
      this.localizationDictionary,
      this.localizationLocale
    );
  }

  /**
   * Parses an array of arguments into a structured object.
   * @param argv The array of arguments to parse
   * @param alreadyParsed Optional pre-parsed values to seed the result with.
   *   Already-set keys are preserved during parsing (e.g. positionals that
   *   already have a value are skipped). Validation and normalization still
   *   run on the complete result.
   * @returns The parsed arguments
   */
  parse(
    argv: string[] = typeof process !== 'undefined'
      ? hideBin(process.argv)
      : [],
    alreadyParsed?: Record<string, unknown>
  ) {
    const argvClone = [...argv];
    const result: any = {
      ...alreadyParsed,
      unmatched: [],
    };
    // Aligned 1:1 with `result.unmatched`, so two occurrences of the same
    // token keep their own provenance.
    const unmatchedOrigins: (UnmatchedOrigin | undefined)[] = [];
    // Provenance recorded by a previous parse of the same argv chain. cli-forge
    // re-feeds leftover unmatched tokens into its final parse, where `-x` alone
    // no longer says which group it came from. Consumed in order, so repeated
    // characters keep their own origin.
    const carriedOrigins = [...this.shortFlagGroupOrigins];
    // Cleared up front, and refilled once the loop finishes, so a parse that
    // throws part way through leaves nothing stale behind. Mutated in place
    // because parsers cloned from this one share the array.
    const recordOrigins = this.options.recordUnmatchedOrigins !== false;
    if (recordOrigins) {
      this.shortFlagGroupOrigins.length = 0;
    }
    const pushUnmatched = (value: string, origin?: UnmatchedOrigin) => {
      if (!origin) {
        const carried = carriedOrigins.findIndex((o) => o.value === value);
        if (carried !== -1) {
          origin = carriedOrigins.splice(carried, 1)[0];
        }
      }
      result.unmatched.push(value);
      unmatchedOrigins.push(origin);
    };
    let arg = argvClone.shift();
    let matchedPositionals = 0;
    while (arg !== undefined) {
      if (arg === '--') {
        result['--'] = argvClone;
        break;
      }
      // Found a flag + value
      if (isFlag(arg)) {
        // Split on the FIRST `=` only, so `--name=a=b` yields the value `a=b`.
        const equalsIndex = arg.indexOf('=');
        const maybeArg = equalsIndex === -1 ? arg : arg.slice(0, equalsIndex);
        const maybeValue =
          equalsIndex === -1 ? undefined : arg.slice(equalsIndex + 1);
        const token = readArgKeys(
          maybeArg as `-${string}`,
          this.options.stripDashed
        );
        const resolved = token.keys.map((key) => ({
          key,
          configuredKey: getConfiguredOptionKey<TArgs>(
            key,
            this.configuredOptions
          ),
        }));
        // Handles unmatched flags - only unmatched if NONE of the keys match
        if (
          resolved.every(({ configuredKey }) => configuredKey === undefined)
        ) {
          if (this.options.unmatchedParser(arg, argvClone, this)) {
            arg = argvClone.shift();
            continue;
          }
          pushUnmatched(arg);
          let next = argvClone.shift();
          // Collect all the values until the next flag
          while (next && !isNextFlag(next)) {
            pushUnmatched(next);
            next = argvClone.shift();
          }
          arg = next;
          continue;
        }
        // A short-flag group is flags up to the first option that takes a
        // value. That option ends the group: the rest of the token is its
        // value, so `-fnvalue`, `-fn=value` and `-fn value` agree, and the
        // trailing characters are never resolved as flags.
        let members = resolved;
        // The value handed to `valueReceiver`, when the token carries one.
        let attachedValue = maybeValue;
        let valueReceiver: (typeof resolved)[number] | undefined;
        if (token.kind === 'short') {
          const firstValueTaking = resolved.findIndex(
            ({ configuredKey }) =>
              configuredKey !== undefined &&
              !supportsNegation(this.configuredOptions[configuredKey])
          );
          if (firstValueTaking !== -1) {
            members = resolved.slice(0, firstValueTaking + 1);
            valueReceiver = resolved[firstValueTaking];
            const rest = resolved
              .slice(firstValueTaking + 1)
              .map(({ key }) => key)
              .join('');
            if (rest) {
              attachedValue =
                rest + (maybeValue === undefined ? '' : `=${maybeValue}`);
            }
          }
        }
        // A short-flag group names distinct options, so a character that
        // resolves to nothing is an unknown flag and is reported on its own.
        // A long flag's keys are alternate spellings of ONE option, where only
        // one spelling is expected to resolve, so unresolved keys are ignored.
        if (token.kind === 'short') {
          for (const { key, configuredKey } of members) {
            if (configuredKey === undefined) {
              pushUnmatched(`-${key}`, {
                value: `-${key}`,
                token: maybeArg,
                kind: 'partial-short-flag-group',
              });
            }
          }
        }
        // Deduplicate configured keys to avoid processing the same option twice
        const appliedKeys = new Set<string>();
        const appliedMembers = members.filter(({ configuredKey }) => {
          if (
            configuredKey === undefined ||
            appliedKeys.has(String(configuredKey))
          ) {
            return false;
          }
          appliedKeys.add(String(configuredKey));
          return true;
        });
        // With no value-taking member, an `=value` goes to the last member, so
        // `-fb=false` reads like `--bar=false`. A long flag has exactly one
        // member once its alternate spellings are deduplicated.
        valueReceiver ??= appliedMembers[appliedMembers.length - 1];
        for (const member of appliedMembers) {
          const { key, configuredKey } = member;
          const receivedValue =
            member === valueReceiver ? attachedValue : undefined;
          if (receivedValue !== undefined) {
            argvClone.unshift(receivedValue);
          }
          const configuration =
            this.configuredOptions[configuredKey as keyof TArgs];
          const value = tryParseValue(
            this.parserMap[configuration.type],
            {
              config: configuration,
              tokens: argvClone,
              current: result[configuration.key],
              providedFlag: token.kind === 'short' ? `-${key}` : maybeArg,
              attached: receivedValue !== undefined,
            },
            { lenient: this.options.lenient }
          );
          result[configuration.key] = value;
          // The argv loop stops at an empty token, so an empty `--flag=`
          // value the parser left unread would drop every later argument.
          if (
            attachedValue === '' &&
            member === valueReceiver &&
            argvClone[0] === ''
          ) {
            argvClone.shift();
          }
        }
        // Advance past the flag token exactly once, no matter how many options
        // the group named. Members that take values have already consumed them
        // from `argvClone`.
        arg = argvClone.shift();
        // Found a positional argument
      } else {
        // Try unmatchedParser first (e.g., for subcommand discovery).
        // This allows subcommand tokens to be intercepted before
        // positional matching greedily consumes them.
        if (this.options.unmatchedParser(arg, argvClone, this)) {
          arg = argvClone.shift();
          continue;
        }
        let configuration = this.configuredPositionals[matchedPositionals];
        // Handles if a positional argument was already set by a flag.
        while (configuration && result[configuration.key] !== undefined) {
          matchedPositionals++;
          configuration = this.configuredPositionals[matchedPositionals];
        }
        if (configuration && configuration.positional === true) {
          argvClone.unshift(arg);
          const value = tryParseValue(
            this.parserMap[configuration.type],
            {
              config: configuration,
              tokens: argvClone,
              current: result[configuration.key],
            },
            { lenient: this.options.lenient }
          );
          result[configuration.key] = value;
          matchedPositionals++;
        } else {
          result.unmatched.push(arg);
        }
        arg = argvClone.shift();
      }
    }

    for (const origin of unmatchedOrigins) {
      if (origin && recordOrigins) {
        this.shortFlagGroupOrigins.push(origin);
      }
    }

    if (this.options.validate === false) {
      return (
        this.options.normalize === false
          ? result
          : this.normalizeOptions(result)
      ) as TArgs;
    }
    return this.validateAndNormalizeResults(result, unmatchedOrigins) as TArgs;
  }

  private normalizeOptions(result: any) {
    const normalized = { ...result };
    for (const key in this.configuredOptions) {
      const configuration = this.configuredOptions[key];
      if (normalized[key] === undefined) {
        if (
          // If env not disabled for this option, and env is enabled for parser
          (configuration.env !== false &&
            !(
              typeof configuration.env === 'object' &&
              configuration.env.populate === false
            ) &&
            this.shouldReadFromEnv) ||
          // OR the env is explicitly enabled for this option, and populate is not disabled
          (configuration.env &&
            !(
              typeof configuration.env === 'object' &&
              configuration.env.populate === false
            ))
        ) {
          const envValue = this.readFromEnv(configuration);
          if (envValue) {
            normalized[configuration.key] = envValue;
          }
        }
        if (normalized[configuration.key] === undefined) {
          const configValue = this.readFromConfig(configuration);
          if (configValue !== undefined) {
            normalized[configuration.key] = configValue;
          }
        }
        if (configuration.default !== undefined) {
          normalized[configuration.key] ??= readDefaultValue(configuration)[0];
        }
      }
      // Apply nested defaults for object options (before coerce)
      if (
        isObjectOptionConfig(configuration) &&
        normalized[configuration.key] !== undefined
      ) {
        if (configuration.properties) {
          normalized[configuration.key] = applyNestedObjectDefaults(
            normalized[configuration.key],
            configuration
          );
          // Now apply coerce after defaults have been applied
          if (configuration.coerce) {
            normalized[configuration.key] = (
              configuration.coerce as (s: any) => any
            )(normalized[configuration.key]);
          }
        }
      }
      this.reflectEnv(configuration, normalized[configuration.key]);
    }
    return normalized;
  }

  private validateAndNormalizeResults(
    result: any,
    unmatchedOrigins: (UnmatchedOrigin | undefined)[] = []
  ) {
    const errors: Error[] = [];
    const normalized = this.normalizeOptions(result);
    const partial = { ...normalized };

    // A boolean set to `false` (`--no-x`, `--x=false`, `default: false`) is
    // not "set" for the purposes of `conflicts` and `implies`.
    const isSet = (key: string) =>
      normalized[key] !== undefined &&
      !(
        this.configuredOptions[key as keyof TArgs]?.type === 'boolean' &&
        normalized[key] === false
      );

    const validateConflicts = (configuration: InternalOptionConfig) => {
      if (this.configuredConflicts[configuration.key]) {
        for (const conflict of this.configuredConflicts[configuration.key]) {
          if (isSet(conflict)) {
            const error = new Error(
              `Provided option ${configuration.key} conflicts with ${conflict}`
            );
            delete partial[configuration.key];
            delete partial[conflict];
            delete error.stack;
            errors.push(error);
          }
        }
      }
    };

    const validateImplications = (configuration: InternalOptionConfig) => {
      if (this.configuredImplies[configuration.key]) {
        for (const imply of this.configuredImplies[configuration.key]) {
          if (!isSet(imply)) {
            const error = new Error(
              `If ${configuration.key} is set, ${imply} is required.`
            );
            delete partial[configuration.key];
            delete error.stack;
            errors.push(error);
          }
        }
      }
    };

    for (const configurationKey in this.configuredOptions) {
      const configuration = this.configuredOptions[configurationKey];
      try {
        validateOption(configuration, normalized[configuration.key]);
        // Handle nested object properties
        if (
          isObjectOptionConfig(configuration) &&
          configuration.properties &&
          normalized[configuration.key] !== undefined
        ) {
          normalized[configuration.key] = normalizeAndValidateObjectProperties(
            normalized[configuration.key],
            configuration,
            configuration.key,
            errors
          );
        }
        if (isSet(configuration.key)) {
          validateConflicts(configuration);
          validateImplications(configuration);
        }
      } catch (e: any) {
        delete partial[configuration.key];
        errors.push(e);
      }
    }

    if (this.options.strict && result.unmatched?.length) {
      const strict = resolveStrictOptions(this.options.strict);
      const configuredOptions = this.configuredOptions as Record<
        string,
        InternalOptionConfig
      >;
      for (let i = 0; i < result.unmatched.length; i++) {
        const unmatchedArg: string = result.unmatched[i];
        const origin = unmatchedOrigins[i];
        if (origin?.kind === 'partial-short-flag-group') {
          if (strict.partialShortFlagGroups) {
            errors.push(
              new UnknownOptionError(
                unmatchedArg,
                getSuggestedOptionsForUnknownInput(
                  unmatchedArg,
                  configuredOptions,
                  origin.token
                ),
                origin.token
              )
            );
          }
          continue;
        }
        if (unmatchedArg.startsWith('-')) {
          if (strict.unknownOptions) {
            errors.push(
              new UnknownOptionError(
                unmatchedArg,
                getSuggestedOptionsForUnknownInput(
                  unmatchedArg,
                  configuredOptions
                )
              )
            );
          }
          continue;
        }
        if (strict.unknownArguments) {
          errors.push(new UnknownArgumentError(unmatchedArg));
        }
      }
    }

    if (errors.length) {
      const error = new ValidationFailedError<TArgs>(
        errors.map((error) =>
          error instanceof Error ? error : new Error(error)
        ),
        `Validation failed for one or more options`,
        partial
      );
      if (
        getEnvironmentProvider().getEnv(
          getEnvKey(this.envPrefix || 'CLI', 'VERBOSE_LOGGING')
        ) !== 'true'
      ) {
        error.stack = undefined;
      }
      throw error;
    }
    return normalized;
  }

  private readFromEnv(configuration: InternalOptionConfig) {
    const envKey = this.getEnvKey(configuration);
    const envValue = getEnvironmentProvider().getEnv(envKey);
    if (envValue) {
      return tryParseValue(this.parserMap[configuration.type], {
        config: configuration,
        tokens: [envValue],
        providedFlag: `--${configuration.key}`,
      });
    }
  }

  private reflectEnv(configuration: InternalOptionConfig, value: any) {
    // Skip reflection if:
    if (
      // - Global reflect is disabled, and local reflect is not enabled
      (this.shouldReflectEnv !== true && configuration.env !== true) ||
      // - Local reflect is explicitly disabled
      configuration.env === false ||
      (typeof configuration.env === 'object' &&
        configuration.env.reflect === false)
    ) {
      return;
    }

    const envKey = this.getEnvKey(configuration);
    if (value !== undefined) {
      getEnvironmentProvider().setEnv(envKey, value);
    }
  }

  private cachedConfigKey: number | undefined;
  private cachedConfig: Partial<TArgs> | null | undefined;

  private getEnvKey(configuration: InternalOptionConfig) {
    const { envKey: configuredKey, prefix } =
      typeof configuration.env === 'string'
        ? { envKey: configuration.env, prefix: this.envPrefix }
        : typeof configuration.env === 'boolean'
        ? { envKey: configuration.key, prefix: this.envPrefix }
        : {
            envKey: configuration.env?.key ?? configuration.key,
            prefix:
              configuration.env?.prefix === false ? undefined : this.envPrefix,
          };
    const envKey = getEnvKey(prefix, configuredKey);
    return envKey;
  }

  private readFromConfig(configuration: InternalOptionConfig) {
    if (
      this.cachedConfig === undefined ||
      this.cachedConfigKey !== this.configuredConfigurationProviders.length
    ) {
      this.cachedConfig = new AggregateConfigProvider(
        this.configuredConfigurationProviders
      ).load(getEnvironmentProvider().cwd());
      this.cachedConfigKey = this.configuredConfigurationProviders.length;
    }
    return this.cachedConfig?.[configuration.key as keyof TArgs];
  }

  /**
   * Registers that a set of options cannot be provided at the same time.
   * @param options The options that cannot be provided together.
   */
  conflicts(...options: [string, string, ...string[]]) {
    for (let i = 0; i < options.length; i++) {
      const option = options[i];
      this.configuredConflicts[option] ??= new Set();
      for (let j = 0; j < options.length; j++) {
        if (i !== j) {
          this.configuredConflicts[option].add(options[j]);
        }
      }
    }
    return this;
  }

  /**
   * Registers that the presence of one option implies the presence of one or more other options.
   * @param options The options that imply the other option.
   */
  implies(option: string, ...options: string[]) {
    this.configuredImplies[option] ??= new Set();
    for (const opt of options) {
      this.configuredImplies[option].add(opt);
    }
    return this;
  }

  /**
   * Enables or disables strict mode. When strict mode is enabled, the parser throws a validation error
   * when unmatched arguments are encountered. Unmatched arguments are those that don't match any
   * configured option or positional argument.
   *
   * Pass a {@link StrictOptions} object to turn individual checks off. The
   * object is spread over the all-checks-on default, so
   * `strict({ unknownArguments: false })` reads as "strict, except stray
   * positionals".
   * @param enable Whether to enable strict mode, or which checks to run. Defaults to true.
   * @returns The parser instance for method chaining.
   *
   * @example
   * ```ts
   * parser()
   *   .option('port', { type: 'number' })
   *   // reject unknown flags, but pass stray positionals through to `unmatched`
   *   .strict({ unknownArguments: false });
   * ```
   */
  strict(enable: boolean | StrictOptions = true) {
    this.options.strict = enable;
    return this;
  }

  /**
   * Used to combine two parsers into a single parser. Mutates `this`, but returns with updated typings
   * @param parser The parser to augment the current parser with.
   * @returns The updated parser instance.
   */
  augment<TAugment extends ParsedArgs>(
    parser: ArgvParser<TAugment>
  ): ArgvParser<TArgs & TAugment> {
    const thisAsNewType = this as any as ArgvParser<TArgs & TAugment>;
    thisAsNewType.configuredOptions = {
      ...this.configuredOptions,
      ...parser.configuredOptions,
    };
    thisAsNewType.configuredPositionals = [
      ...this.configuredPositionals,
      ...parser.configuredPositionals,
    ];
    return thisAsNewType;
  }

  clone(parserOptions: ParserOptions<TArgs> = this.options) {
    const clone = new ArgvParser(parserOptions);

    clone.configuredOptions = { ...this.configuredOptions };
    clone.configuredPositionals = [...this.configuredPositionals];
    clone.configuredConflicts = { ...this.configuredConflicts };
    clone.configuredImplies = { ...this.configuredImplies };
    clone.localizationDictionary = this.localizationDictionary;
    clone.localizationLocale = this.localizationLocale;
    clone.localizationFunction = this.localizationFunction;
    clone.envPrefix = this.envPrefix;
    clone.shouldReadFromEnv = this.shouldReadFromEnv;
    clone.shouldReflectEnv = this.shouldReflectEnv;
    clone.configuredConfigurationProviders = [
      ...this.configuredConfigurationProviders,
    ];
    // Shared by reference, and rewritten in place by parse: a caller that
    // parses with one clone and validates with another still needs to know
    // which group an unmatched short flag came from.
    clone.shortFlagGroupOrigins = this.shortFlagGroupOrigins;

    return clone;
  }

  /**
   * Creates a new parser that holds only the listed options. The original
   * parser is left unchanged.
   * @param keys The options to keep.
   * @returns A new parser with only the listed options registered.
   *
   * @example
   * ```ts
   * parser()
   *   .option('verbose', { type: 'boolean' })
   *   .option('logFile', { type: 'string' })
   *   .pick(['verbose']); // only `verbose` is registered
   * ```
   */
  pick<K extends Exclude<keyof TArgs, keyof ParsedArgs>>(
    keys: readonly K[]
  ): ArgvParser<ParsedArgs & Pick<TArgs, K>> {
    const kept = new Set<PropertyKey>(keys);
    return this.cloneWithOptions((key) => kept.has(key));
  }

  /**
   * Creates a new parser that holds every option except the listed ones. The
   * original parser is left unchanged.
   * @param keys The options to drop.
   * @returns A new parser without the listed options.
   *
   * @example
   * ```ts
   * parser()
   *   .option('verbose', { type: 'boolean' })
   *   .option('logFile', { type: 'string' })
   *   .omit(['logFile']); // only `verbose` is registered
   * ```
   */
  omit<K extends Exclude<keyof TArgs, keyof ParsedArgs>>(
    keys: readonly K[]
  ): ArgvParser<ParsedArgs & Omit<TArgs, K>> {
    const dropped = new Set<PropertyKey>(keys);
    return this.cloneWithOptions((key) => !dropped.has(key));
  }

  /**
   * Clones the parser, keeping only options that pass `keep`. Conflicts and
   * implications that name a dropped option go with it.
   */
  private cloneWithOptions(keep: (key: string) => boolean): ArgvParser<any> {
    const clone = this.clone();
    clone.configuredOptions = Object.fromEntries(
      Object.entries(this.configuredOptions).filter(([key]) => keep(key))
    ) as typeof clone.configuredOptions;
    clone.configuredPositionals = this.configuredPositionals.filter((p) =>
      keep(p.key)
    );
    clone.configuredConflicts = filterOptionRelations(
      this.configuredConflicts,
      keep
    );
    clone.configuredImplies = filterOptionRelations(
      this.configuredImplies,
      keep
    );
    return clone;
  }

  asReadonly(): ReadonlyArgvParser<TArgs> {
    return this;
  }

  /**
   * Gets the display key for an option, which may be localized.
   * @param key The storage key
   * @returns The localized display key, or the original key if not localized
   */
  getDisplayKey(key: string): string {
    return this.localizedText(key);
  }

  /**
   * Gets the localization dictionary if configured.
   * @returns The localization dictionary, or undefined if not configured
   */
  getLocalizationDictionary(): LocalizationDictionary | undefined {
    return this.localizationDictionary;
  }

  /**
   * Gets documentation sections for all configured configuration providers.
   * @returns An array of documentation sections, one per provider that implements describeConfig.
   */
  getConfigurationDocs(): ConfigurationDocSection[] {
    const sections: ConfigurationDocSection[] = [];
    for (const entry of this.configuredConfigurationProviders) {
      const provider = entry.provider;
      if (isAggregateConfigProvider(provider)) {
        sections.push(...provider.describeConfig());
      } else if (provider.describeConfig) {
        sections.push(provider.describeConfig());
      }
    }
    return sections;
  }

  /**
   * Returns the environment variable configuration for this parser, used by documentation generation.
   */
  getEnvInfo(): { prefix?: string; enabled: boolean } {
    return {
      prefix: this.envPrefix,
      enabled: this.shouldReadFromEnv ?? false,
    };
  }
}

/**
 * Small helper function to create a new parser instance.
 * @param opts see {@link ParserOptions}
 * @returns new parser, see {@link ArgvParser}
 */
export function parser(opts?: ParserOptions) {
  return new ArgvParser(opts);
}

function validateOption<TConfig extends Internal<UnknownOptionConfig>, TVal>(
  optionConfig: TConfig,
  value: TVal
) {
  // oneOf options handle choices/validate per-value-type inside the parser;
  // only the required check applies at the top level.
  if (optionConfig.type === 'oneOf') {
    if (optionConfig.required && value === undefined) {
      const e = new Error(
        `Missing required${
          optionConfig.positional ? ' positional' : ''
        } option ${optionConfig.key}`
      );
      delete e.stack;
      throw e;
    }
    return;
  }
  if ('choices' in optionConfig && optionConfig.choices) {
    const choices = [
      ...new Set<TVal>(
        [
          typeof optionConfig.choices === 'function'
            ? optionConfig.choices()
            : optionConfig.choices,
        ].flat() as TVal[]
      ),
    ];
    optionConfig.validate ??= () => true;
    optionConfig.validate = (val: TVal | TVal[]) => {
      if (
        !(Array.isArray(val)
          ? // If option config is an array, check if all values are in choices
            val.every((v) => choices.includes(v))
          : // If option config is not an array, check if value is in choices
            choices.includes(val))
      ) {
        return `Invalid value "${val}" for${
          optionConfig.positional ? ' positional' : ''
        } option ${optionConfig.key}. Valid values are: ${choices.join(', ')}`;
      }
      return true;
    };
  }
  if (optionConfig.validate && value != undefined) {
    value;
    let result: ReturnType<Required<CommonOptionConfig<any>>['validate']>;
    try {
      result = optionConfig.validate(value);
    } catch (e) {
      throw new Error(
        `Validation failed for${
          optionConfig.positional ? ' positional' : ''
        } option ${optionConfig.key}`,
        { cause: e }
      );
    }
    if (typeof result === 'string') {
      const e = new Error(result);
      delete e.stack;
      throw e;
    }
    if (result === false) {
      const e = new Error(
        `Invalid value "${value}" for${
          optionConfig.positional ? ' positional' : ''
        } option ${optionConfig.key}`
      );
      delete e.stack;
      throw e;
    }
  }
  if (optionConfig.required && value === undefined) {
    const e = new Error(
      `Missing required${optionConfig.positional ? ' positional' : ''} option ${
        optionConfig.key
      }`
    );
    delete e.stack;
    throw e;
  }
}

export function tryParseValue(
  parser: Parser<InternalOptionConfig>,
  input: ParserContext<InternalOptionConfig>,
  options?: { lenient?: boolean }
) {
  if (!parser) {
    throw new Error(
      `No parser found for option ${input.config.key} with type ${input.config.type}`
    );
  }
  try {
    const val = parser(input);
    // For object types, defer coerce until after nested defaults are applied
    // For other types, apply coerce immediately
    if (input.config.type === 'object') {
      return val;
    }
    // For oneOf types, coerce is per-value-type and handled inside the parser
    if (input.config.type === 'oneOf') {
      return val;
    }
    return (input.config.coerce as (s: any) => any)?.(val) ?? val;
  } catch (e) {
    if (e instanceof NoValueError) {
      if (input.config.default !== undefined) {
        return readDefaultValue(input.config)[0];
      }
      if (options?.lenient) {
        return undefined;
      }
      throw new Error(`Expected a value for ${input.config.key}`);
    }
    if (options?.lenient) {
      return undefined;
    }
    throw e;
  }
}

export class ValidationFailedError<T> extends AggregateError {
  constructor(
    errors: Error[],
    message: string,
    public partialArgV: Partial<T>
  ) {
    super(errors, message);
  }
}

export class UnknownArgumentError extends Error {
  constructor(public input: string, public suggestions: string[] = []) {
    super(`Unknown argument: ${input}`);
    this.name = 'UnknownArgumentError';
    delete this.stack;
  }
}

export class UnknownOptionError extends UnknownArgumentError {
  constructor(
    input: string,
    public suggestedOptions: string[] = [],
    /**
     * The argv token `input` was typed in, when it differs — a short-flag group
     * reports each unresolved character, so `-prc` produces an error for `-c`
     * with a token of `-prc`.
     */
    public token?: string
  ) {
    super(input, suggestedOptions);
    this.name = 'UnknownOptionError';
    if (token && token !== input) {
      this.message = `Unknown argument: ${input} (in ${token})`;
    }
  }
}

/**
 * Copies a conflicts or implies map, keeping only options that pass `keep`
 * on both sides of each relation.
 */
function filterOptionRelations(
  relations: Record<string, Set<string>>,
  keep: (key: string) => boolean
): Record<string, Set<string>> {
  const result: Record<string, Set<string>> = {};
  for (const [key, related] of Object.entries(relations)) {
    if (!keep(key)) continue;
    const kept = new Set([...related].filter(keep));
    if (kept.size > 0) {
      result[key] = kept;
    }
  }
  return result;
}

/**
 * Applies default values to nested properties of an object option recursively.
 * This is called during normalization, before coerce is applied.
 * This function is only called when the parent object exists (has at least one property set).
 * @param value The current value of the object
 * @param config The object option configuration
 * @returns The object with defaults applied to nested properties
 */
function applyNestedObjectDefaults(
  value: Record<string, any>,
  config: ObjectOptionConfig<any, any>
): Record<string, any> {
  const normalized = { ...value };

  for (const propKey in config.properties) {
    const propConfig = config.properties[propKey];

    // Apply defaults for undefined properties
    if (normalized[propKey] === undefined && propConfig.default !== undefined) {
      normalized[propKey] = readDefaultValue(propConfig)[0];
    }

    // Recursively handle nested objects
    if (
      propConfig.type === 'object' &&
      'properties' in propConfig &&
      normalized[propKey] !== undefined
    ) {
      normalized[propKey] = applyNestedObjectDefaults(
        normalized[propKey],
        propConfig
      );
    }
  }

  return normalized;
}

/**
 * @param input The unmatched token to suggest replacements for.
 * @param configuredOptions The options declared on the parser.
 * @param token When `input` is a single character pulled out of a short-flag
 *   group, the group token it came from. Searched alongside `input` so a typoed
 *   multi-char alias (`-prc` for `--prc`) is still suggested — the character
 *   alone is too short to reach it.
 */
function getSuggestedOptionsForUnknownInput(
  input: string,
  configuredOptions: Record<string, InternalOptionConfig>,
  token?: string
): string[] {
  const validOptions = new Set<string>();

  const aliases = (config: InternalOptionConfig): string[] =>
    (config.alias ?? []).map((alias) => {
      if (typeof alias !== 'string') {
        throw new TypeError(
          `Expected alias for option "${config.key}" to be a string`
        );
      }
      return alias;
    });

  for (const key in configuredOptions) {
    const config = configuredOptions[key];
    validOptions.add(`--${config.key}`);

    for (const alias of aliases(config)) {
      validOptions.add(alias.length === 1 ? `-${alias}` : `--${alias}`);
    }

    if (supportsNegation(config)) {
      validOptions.add(`--no-${config.key}`);
      for (const alias of aliases(config)) {
        if (alias.length > 1) {
          validOptions.add(`--no-${alias}`);
        }
      }
    }
  }

  // The whole token is searched first: when both hit, `-prc` → `--prc` is the
  // one the user meant, not whatever single letter is one edit from `-c`.
  const candidates = [...validOptions];
  const suggestions: string[] = [];
  for (const search of [token, input]) {
    if (!search) continue;
    const suggestion = calculateSuggestedString(
      search.split('=')[0],
      candidates
    );
    if (suggestion && !suggestions.includes(suggestion)) {
      suggestions.push(suggestion);
    }
  }
  return suggestions;
}

/**
 * Validates nested properties of an object option recursively.
 * This is called during validation, after defaults have been applied and before coerce.
 * Checks required properties at any depth.
 * @param value The current value of the object
 * @param config The object option configuration
 * @param keyPath The path to this property for error messages
 * @param errors Array to collect validation errors
 * @returns The validated value
 */
function normalizeAndValidateObjectProperties(
  value: Record<string, any> | undefined,
  config: ObjectOptionConfig<any, any>,
  keyPath: string,
  errors: Error[]
): Record<string, any> | undefined {
  // If the object is undefined and not required, skip processing
  if (value === undefined) {
    return value;
  }

  const normalized = { ...value };

  for (const propKey in config.properties) {
    const propConfig = config.properties[propKey];
    const propPath = `${keyPath}.${propKey}`;

    // Validate required properties
    if (propConfig.required && normalized[propKey] === undefined) {
      const e = new Error(`Missing required option ${propPath}`);
      delete e.stack;
      errors.push(e);
    }

    // Recursively handle nested objects
    if (propConfig.type === 'object' && 'properties' in propConfig) {
      normalized[propKey] = normalizeAndValidateObjectProperties(
        normalized[propKey],
        propConfig,
        propPath,
        errors
      );
    }
  }

  return normalized;
}
