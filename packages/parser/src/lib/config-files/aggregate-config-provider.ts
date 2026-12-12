import { getFileSystemProvider } from '../environment-provider.js';
import {
  ConfigurationProvider,
  ConfigurationDocSection,
  DefaultConfig,
} from './configuration-loader.js';
import { toFilePath } from './utils.js';

/**
 * Resolved `default` locations, keyed by registration entry. Each `default`
 * is resolved at most once, and parser clones share entries, so they share
 * the result too.
 */
const resolvedDefaults = new WeakMap<object, string | URL | null>();

/** In-flight async `default` resolutions, so each function runs once. */
const pendingDefaults = new WeakMap<object, Promise<void>>();

/**
 * Records an in-flight async `default`. A rejection clears the record, so
 * a later resolve call retries instead of replaying the failure.
 */
function trackPending(
  entry: ProviderEntry<any>,
  value: PromiseLike<string | URL | null>
): Promise<void> {
  const settle = Promise.resolve(value).then(
    (resolved) => {
      resolvedDefaults.set(entry, resolved ?? null);
      pendingDefaults.delete(entry);
    },
    (error) => {
      pendingDefaults.delete(entry);
      throw error;
    }
  );
  pendingDefaults.set(entry, settle);
  return settle;
}

/**
 * Resolves every `default` in the given entries, including entries nested
 * in registered aggregates. Sync values resolve immediately. Returns a
 * promise only when an async `default` is pending, so callers that must
 * stay synchronous can skip the await.
 */
export function resolveProviderDefaults(
  entries: readonly ProviderEntry<any>[]
): Promise<void> | undefined {
  const pending: Promise<void>[] = [];
  for (const entry of entries) {
    if (isAggregateConfigProvider(entry.provider)) {
      const nested = entry.provider.resolveDefaults();
      if (nested) pending.push(nested);
    }
    if (entry.default == null || resolvedDefaults.has(entry)) continue;
    const inFlight = pendingDefaults.get(entry);
    if (inFlight) {
      pending.push(inFlight);
      continue;
    }
    const value =
      typeof entry.default === 'function' ? entry.default() : entry.default;
    if (isPromiseLike(value)) {
      pending.push(trackPending(entry, value));
    } else {
      resolvedDefaults.set(entry, value ?? null);
    }
  }
  return pending.length > 0
    ? Promise.all(pending).then(() => undefined)
    : undefined;
}

const UNRESOLVED_ASYNC_DEFAULT =
  'A configuration provider has an async `default` that has not been resolved yet. ' +
  'Call `await parser.resolveConfigDefaults()` (or `await aggregate.resolveDefaults()`) before loading.';

function resolveDefaultSync(entry: ProviderEntry<any>): string | URL | null {
  const cached = resolvedDefaults.get(entry);
  if (cached !== undefined) return cached;
  if (entry.default == null) return null;
  if (pendingDefaults.has(entry)) throw new Error(UNRESOLVED_ASYNC_DEFAULT);
  const value =
    typeof entry.default === 'function' ? entry.default() : entry.default;
  if (isPromiseLike(value)) {
    // Keep the result so a later resolve call doesn't run the function again.
    trackPending(entry, value).catch(() => undefined);
    throw new Error(UNRESOLVED_ASYNC_DEFAULT);
  }
  resolvedDefaults.set(entry, value ?? null);
  return value ?? null;
}

function isPromiseLike(
  value: unknown
): value is PromiseLike<string | URL | null> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

type LoadResult<T> = {
  own: Partial<T>;
  extendsRef?: string;
  /** Directory that a relative `extends` resolves against. */
  extendsBase?: string;
  /** Leaf provider that owns every key in `own`, when known. */
  owner?: AnyProvider<T>;
  childProvenance?: Map<string, AnyProvider<T>>;
};

/**
 * A leaf ConfigurationProvider with any location type.
 */
type AnyProvider<T> = ConfigurationProvider<T, any>;

/**
 * A provider child is either a single-file ConfigurationProvider or a nested AggregateConfigProvider.
 */
export type AnyConfigProvider<T> = AnyProvider<T> | AggregateConfigProvider<T>;

/**
 * A config registration can be a single provider or multiple providers.
 * Parser/CLI registration APIs normalize arrays into separate provider entries.
 */
export type ConfigProviderRegistration<T> =
  | AnyConfigProvider<T>
  | readonly AnyConfigProvider<T>[];

/**
 * A config registration whose leaf providers load from locations of type `L`.
 * Lets `.config()` infer `L` from the provider while still typing the
 * provider's config by the parser's args.
 */
export type LocatedConfigProviderRegistration<T, L> =
  | ConfigurationProvider<T, L>
  | AggregateConfigProvider<T>
  | readonly (ConfigurationProvider<T, L> | AggregateConfigProvider<T>)[];

/**
 * A provider entry pairs a provider with optional framework-level metadata.
 */
export type ProviderEntry<T> = {
  provider: AnyConfigProvider<T>;
  /** Location read from and written to when the provider resolves no file. */
  default?: DefaultConfig<any>;
  /**
   * Providers registered alongside this one. The `default` applies only
   * when none of them resolves a file either.
   */
  siblings?: readonly AnyConfigProvider<T>[];
};

/**
 * An updater function that receives the current merged configuration
 * and mutates it in place. Only the properties that are set during the
 * callback are written back to their owning providers.
 */
export type ConfigUpdater<T> = (current: T) => void;

/**
 * An aggregate configuration provider that wraps multiple child providers.
 * It owns the merge logic, tracks per-key provenance, and routes
 * `updateConfig` writes to the correct underlying provider.
 *
 * Unlike {@link ConfigurationProvider}, an aggregate has no `resolve` method —
 * it delegates resolution to its children.
 */
export class AggregateConfigProvider<T> {
  /**
   * The list of child providers, derived from {@link entries}.
   * Read-only to prevent desync with the entries array.
   */
  get providers(): ReadonlyArray<AnyConfigProvider<T>> {
    return this.entries.map((e) => e.provider);
  }

  /**
   * Internal entries storing providers with optional framework metadata.
   */
  private entries: ProviderEntry<T>[];

  /**
   * After {@link load} is called, maps each top-level key to the leaf
   * {@link ConfigurationProvider} that supplied it.
   */
  provenance: Map<string, AnyProvider<T>> = new Map();

  /**
   * The last configuration root passed to {@link load}, stored for
   * use by {@link updateConfig} to find fallback providers.
   */
  private lastConfigurationRoot?: string;

  /**
   * After {@link load} is called, maps each leaf provider that was read from
   * its `default` location to that location, so writes go back to it.
   */
  private defaultLocations = new Map<AnyProvider<T>, string | URL>();

  constructor(providers: (AnyConfigProvider<T> | ProviderEntry<T>)[]) {
    this.entries = providers.map((p) =>
      isProviderEntry(p) ? p : { provider: p }
    );
  }

  /**
   * Resolves every `default` in this aggregate and its nested aggregates.
   * {@link load} is synchronous, so await this first when any `default`
   * is an async function.
   *
   * @returns A promise only when an async `default` is still pending.
   */
  resolveDefaults(): Promise<void> | undefined {
    return resolveProviderDefaults(this.entries);
  }

  /**
   * Adds a provider with optional framework metadata.
   */
  addProvider(
    provider: AnyConfigProvider<T>,
    metadata?: { default?: DefaultConfig<any> }
  ) {
    const entry: ProviderEntry<T> = { provider, ...metadata };
    this.entries.push(entry);
  }

  /**
   * Loads and merges configuration from all child providers.
   * First-registered provider wins when keys overlap.
   *
   * @param configurationRoot The directory to resolve config files from.
   * @param visited Shared visited-file map for circular reference detection.
   * @returns The merged configuration object.
   */
  load(
    configurationRoot: string,
    visited?: Map<AnyProvider<T>, Set<string>>
  ): T {
    return this.loadFrom(
      configurationRoot,
      visited ?? new Map<AnyProvider<T>, Set<string>>(),
      true
    );
  }

  /**
   * @param applyDefaults Whether entries may fall back to their `default`
   *   file. True for the registered tree, including nested aggregates.
   *   False while following `extends`, where a missing file is not a
   *   reason to read a default.
   */
  private loadFrom(
    configurationRoot: string,
    visitedMap: Map<AnyProvider<T>, Set<string>>,
    applyDefaults: boolean
  ): T {
    this.provenance = new Map();
    this.lastConfigurationRoot = configurationRoot;

    // Phase 1: Load each provider's own config, separating extends references.
    // Aggregate children are loaded recursively (they handle extends internally).
    // An entry with a `default` that resolves nothing from the configuration
    // root reads its default file instead, when that file exists.
    this.defaultLocations = new Map();
    const results = new Map<AnyConfigProvider<T>, LoadResult<T>>();

    for (const entry of this.entries) {
      const provider = entry.provider;
      if (isAggregateConfigProvider(provider)) {
        const childResult = provider.loadFrom(
          configurationRoot,
          visitedMap,
          applyDefaults
        );
        for (const [leaf, location] of provider.defaultLocations) {
          this.defaultLocations.set(leaf, location);
        }
        const fromDefault =
          applyDefaults &&
          provider.defaultLocations.size === 0 &&
          !provider.findFirstResolvingProvider(configurationRoot) &&
          !this.siblingResolves(entry, configurationRoot)
            ? this.loadDefault(entry, visitedMap)
            : undefined;
        results.set(
          provider,
          fromDefault ?? {
            own: childResult,
            childProvenance: provider.provenance,
          }
        );
      } else {
        const filename = provider.resolve(configurationRoot);
        if (filename) {
          this.markVisited(provider, toFilePath(filename), visitedMap);
          const { extends: extendsRef, ...own } = (provider.load(filename) ??
            {}) as any;
          results.set(provider, { own, extendsRef });
        } else if (
          applyDefaults &&
          !this.siblingResolves(entry, configurationRoot)
        ) {
          const fromDefault = this.loadDefault(entry, visitedMap);
          if (fromDefault) results.set(provider, fromDefault);
        }
      }
    }

    // Phase 2: Merge explicit values in registration order (first-wins).
    // Explicit values from ANY provider beat extends-derived values.
    const combined: T = {} as T;

    for (const provider of this.providers) {
      const result = results.get(provider);
      if (!result) continue;

      for (const key of Object.keys(result.own as any)) {
        if (!(key in (combined as any))) {
          (combined as any)[key] = (result.own as any)[key];
          if (result.owner) {
            this.provenance.set(key, result.owner);
          } else if (
            isAggregateConfigProvider(provider) &&
            result.childProvenance
          ) {
            const childOwner = result.childProvenance.get(key);
            if (childOwner) {
              this.provenance.set(key, childOwner);
            }
          } else {
            this.provenance.set(key, provider as AnyProvider<T>);
          }
        }
      }
    }

    // Phase 3: Resolve extends chains and merge base values underneath.
    // These only fill keys not already set by any explicit value.
    const fs = getFileSystemProvider();
    for (const provider of this.providers) {
      const result = results.get(provider);
      if (!result?.extendsRef) continue;

      const extendsRoot = result.extendsRef.startsWith('.')
        ? fs.join(result.extendsBase ?? configurationRoot, result.extendsRef)
        : result.extendsRef;
      const extendsAggregate = new AggregateConfigProvider<T>(this.entries);
      const extended = extendsAggregate.loadFrom(
        extendsRoot,
        visitedMap,
        false
      );
      for (const key of Object.keys(extended as any)) {
        if (!(key in (combined as any))) {
          (combined as any)[key] = (extended as any)[key];
          this.provenance.set(
            key,
            result.owner ?? (provider as AnyProvider<T>)
          );
        }
      }
    }

    return combined;
  }

  /**
   * Reads an entry's `default` file, if it has one and the file exists.
   */
  private loadDefault(
    entry: ProviderEntry<T>,
    visitedMap: Map<AnyProvider<T>, Set<string>>
  ): LoadResult<T> | undefined {
    const target = this.defaultTarget(entry);
    if (!target) return undefined;
    const fs = getFileSystemProvider();
    const filePath = toFilePath(target.targetPath);
    if (!fs.existsSync(filePath)) return undefined;

    this.markVisited(target.provider, filePath, visitedMap);
    this.defaultLocations.set(target.provider, target.targetPath);
    const { extends: extendsRef, ...own } = (target.provider.load(
      target.targetPath
    ) ?? {}) as any;
    return {
      own,
      extendsRef,
      extendsBase: fs.dirname(filePath),
      owner: target.provider,
    };
  }

  private markVisited(
    provider: AnyProvider<T>,
    filePath: string,
    visitedMap: Map<AnyProvider<T>, Set<string>>
  ) {
    const loaderVisited = visitedMap.get(provider) ?? new Set<string>();
    if (loaderVisited.has(filePath)) {
      throw new Error(
        `Circular reference detected in configuration file: ${filePath}. This is likely caused by an "extends" property pointing to a directory which doesn't contain a configuration file.`
      );
    }
    loaderVisited.add(filePath);
    visitedMap.set(provider, loaderVisited);
  }

  /**
   * The leaf provider and resolved location for an entry's `default`, or
   * undefined when it has none or it resolves to null. Reads accept any
   * provider. Writes pass `writable` to skip providers without
   * `updateConfig`.
   */
  private defaultTarget(
    entry: ProviderEntry<T>,
    writable = false
  ): { provider: AnyProvider<T>; targetPath: string | URL } | undefined {
    if (entry.default == null) return undefined;
    const provider = isAggregateConfigProvider(entry.provider)
      ? this.findFirstLeafProvider(entry.provider)
      : entry.provider;
    if (!provider || (writable && !provider.updateConfig)) return undefined;
    const targetPath = resolveDefaultSync(entry);
    return targetPath == null ? undefined : { provider, targetPath };
  }

  /**
   * Updates configuration by routing each key to its owning provider.
   * Keys not found in provenance are routed to the first resolving provider.
   * If no provider resolves, attempts to use a provider with a `default` config
   * to create a new configuration file.
   *
   * @param values Partial configuration to write.
   */
  async updateConfig(values: Partial<T>): Promise<void>;
  /**
   * Updates configuration via an updater function. The current merged
   * configuration is wrapped in a proxy that tracks which properties are set.
   * Only the changed properties are written back to their owning providers.
   *
   * @param updater A function that receives the current config and mutates it in place.
   */
  async updateConfig(updater: ConfigUpdater<T>): Promise<void>;
  async updateConfig(
    valuesOrUpdater: Partial<T> | ConfigUpdater<T>
  ): Promise<void> {
    await resolveProviderDefaults(this.entries);

    let values: Partial<T>;
    if (typeof valuesOrUpdater === 'function') {
      values = this.trackUpdates(valuesOrUpdater);
    } else {
      values = valuesOrUpdater;
    }

    // Group keys by their owning provider
    const updatesByProvider = new Map<
      AnyProvider<T>,
      { partial: Partial<T>; targetPath?: string | URL }
    >();

    // Find the first leaf provider that resolves (fallback for new keys)
    let fallbackProvider: AnyProvider<T> | undefined;
    let fallbackTargetPath: (string | URL) | undefined;

    if (this.lastConfigurationRoot) {
      fallbackProvider = this.findFirstResolvingProvider(
        this.lastConfigurationRoot
      );
    }

    // If no provider resolves, try to find one with a default
    if (!fallbackProvider) {
      const defaultResult = this.findDefaultTarget();
      if (defaultResult) {
        fallbackProvider = defaultResult.provider;
        fallbackTargetPath = defaultResult.targetPath;
      }
    }

    for (const key of Object.keys(values) as (keyof T & string)[]) {
      const owner = this.provenance.get(key) ?? fallbackProvider;
      if (!owner) {
        throw new Error(
          `Cannot update config key "${key}": no provider resolved and no fallback available. ` +
            'Ensure at least one configuration file exists.'
        );
      }
      if (!owner.updateConfig) {
        throw new Error(
          `Cannot update config key "${key}": the owning provider does not implement updateConfig.`
        );
      }
      const existing = updatesByProvider.get(owner) ?? {
        partial: {} as Partial<T>,
      };
      (existing.partial as any)[key] = values[key];
      // Write back to the default file the key was read from, or to the
      // fallback default when no provider resolves.
      const targetPath =
        this.defaultLocations.get(owner) ??
        (owner === fallbackProvider ? fallbackTargetPath : undefined);
      if (targetPath) {
        existing.targetPath = targetPath;
      }
      updatesByProvider.set(owner, existing);
    }

    // Call each provider's updateConfig with an updater that merges the partial update
    const promises: Promise<void>[] = [];
    for (const [provider, { partial, targetPath }] of updatesByProvider) {
      promises.push(
        provider.updateConfig!(
          (current) => ({ ...(current ?? ({} as T)), ...partial }),
          targetPath ? { targetPath } : undefined
        )
      );
    }
    await Promise.all(promises);
  }

  /**
   * Runs an updater function against a proxy of the merged config,
   * returning only the properties that were set during the callback.
   */
  private trackUpdates(updater: ConfigUpdater<T>): Partial<T> {
    if (!this.lastConfigurationRoot) {
      throw new Error(
        'Cannot use updater function: config has not been loaded yet. Call load() first.'
      );
    }
    // Re-load to get the current merged config
    const current = this.load(this.lastConfigurationRoot);

    const changes: Partial<T> = {} as Partial<T>;
    const proxy = new Proxy(current as object, {
      set(_target, prop, value) {
        (changes as any)[prop] = value;
        return true;
      },
      get(target, prop) {
        return (target as any)[prop];
      },
    }) as T;
    updater(proxy);
    return changes;
  }

  /**
   * Whether any provider registered alongside the entry resolves a file.
   */
  private siblingResolves(
    entry: ProviderEntry<T>,
    configurationRoot: string
  ): boolean {
    return (entry.siblings ?? []).some((sibling) =>
      isAggregateConfigProvider(sibling)
        ? !!sibling.findFirstResolvingProvider(configurationRoot)
        : !!sibling.resolve(configurationRoot)
    );
  }

  /**
   * Finds the first leaf provider that resolves a file in the given root.
   */
  private findFirstResolvingProvider(
    configurationRoot: string
  ): AnyProvider<T> | undefined {
    for (const provider of this.providers) {
      if (isAggregateConfigProvider(provider)) {
        const found = provider.findFirstResolvingProvider(configurationRoot);
        if (found) return found;
      } else {
        if (provider.resolve(configurationRoot)) return provider;
      }
    }
    return undefined;
  }

  /**
   * The first writable `default` target that resolves to a non-null
   * location, searching nested aggregates in registration order.
   */
  private findDefaultTarget():
    | { provider: AnyProvider<T>; targetPath: string | URL }
    | undefined {
    for (const entry of this.entries) {
      const target =
        this.defaultTarget(entry, true) ??
        (isAggregateConfigProvider(entry.provider)
          ? entry.provider.findDefaultTarget()
          : undefined);
      if (target) return target;
    }
    return undefined;
  }

  /**
   * Finds the first non-aggregate leaf provider in a nested structure.
   */
  private findFirstLeafProvider(
    aggregate: AggregateConfigProvider<T>
  ): AnyProvider<T> | undefined {
    for (const provider of aggregate.providers) {
      if (isAggregateConfigProvider(provider)) {
        const found = this.findFirstLeafProvider(provider);
        if (found) return found;
      } else {
        return provider;
      }
    }
    return undefined;
  }

  /**
   * Aggregates documentation sections from all child providers.
   */
  describeConfig(): ConfigurationDocSection[] {
    const sections: ConfigurationDocSection[] = [];
    for (const provider of this.providers) {
      if (isAggregateConfigProvider(provider)) {
        sections.push(...provider.describeConfig());
      } else if (provider.describeConfig) {
        sections.push(provider.describeConfig());
      }
    }
    return sections;
  }
}

/**
 * Type guard to distinguish an AggregateConfigProvider from a ConfigurationProvider.
 */
export function isAggregateConfigProvider<T>(
  provider: AnyConfigProvider<T>
): provider is AggregateConfigProvider<T> {
  return provider instanceof AggregateConfigProvider;
}

/**
 * Type guard to distinguish a ProviderEntry from a bare provider.
 */
function isProviderEntry<T>(
  value: AnyConfigProvider<T> | ProviderEntry<T>
): value is ProviderEntry<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'provider' in value &&
    !(value instanceof AggregateConfigProvider)
  );
}
