// The challenge and page sort registries of a PKC instance (issue #775): pkc.settings.challenges and
// pkc.settings.pageSorts. Each holds everything a community of that instance can name, the built-ins of pkc-js
// included, and says of each entry where it came from.
//
// A registry is never changed in place. It is frozen, and a change builds the next one, so nothing can add or replace
// an entry without the instance knowing, which is what lets it emit `challengeschange` / `pagesortschange` instead of
// every started community asking again on a timer. The functions here are pure; PKC calls them and emits.
//
// No imports: both runtimes and the schema modules can use this without a cycle.

// "built-in": pkc-js ships it. "registered": added on the instance, through the PKC options or a register function.
// A registered entry takes the place of the built-in of its name for as long as it is registered.
export type RegistrySource = "built-in" | "registered";

export type RegistryEntry<Factory> = { factory: Factory; source: RegistrySource };

export type Registry<Factory> = Readonly<Record<string, RegistryEntry<Factory>>>;

// Object.hasOwn is not in the library this is compiled against. A name is whatever a consumer registered, so a
// lookup must not find what every object inherits ("constructor", "toString")
export const hasOwnName = (record: object, name: string): boolean => Object.prototype.hasOwnProperty.call(record, name);

const entryOf = <Factory>(factory: Factory, source: RegistrySource): RegistryEntry<Factory> => Object.freeze({ factory, source });

// The registry of a new instance: the built-ins, with what the options registered over them
export function createRegistry<Factory>({
    builtIns,
    registered
}: {
    builtIns: Readonly<Record<string, Factory>>;
    registered?: Readonly<Record<string, Factory>>;
}): Registry<Factory> {
    const registry: Record<string, RegistryEntry<Factory>> = {};
    for (const [name, factory] of Object.entries(builtIns)) registry[name] = entryOf(factory, "built-in");
    for (const [name, factory] of Object.entries(registered ?? {})) registry[name] = entryOf(factory, "registered");
    return Object.freeze(registry);
}

// The registry with `entries` registered, and the names whose factory is not the one that was there. No name: the
// registry returned is the one passed in
export function registerEntries<Factory>({
    registry,
    entries
}: {
    registry: Registry<Factory>;
    entries: Readonly<Record<string, Factory>>;
}): { registry: Registry<Factory>; names: string[] } {
    const names = Object.keys(entries).filter((name) => {
        const current = hasOwnName(registry, name) ? registry[name] : undefined;
        return !current || current.source !== "registered" || current.factory !== entries[name];
    });
    if (names.length === 0) return { registry, names };
    const next: Record<string, RegistryEntry<Factory>> = { ...registry };
    for (const name of names) next[name] = entryOf(entries[name], "registered");
    return { registry: Object.freeze(next), names };
}

// The registry without the registered entries of `names`, and the names that were removed. A built-in a removed entry
// had taken the place of is listed again. A name that is not registered, or that is a built-in alone, is left as it is
export function unregisterEntries<Factory>({
    registry,
    builtIns,
    names
}: {
    registry: Registry<Factory>;
    builtIns: Readonly<Record<string, Factory>>;
    names: readonly string[];
}): { registry: Registry<Factory>; names: string[] } {
    const removed = [...new Set(names)].filter((name) => hasOwnName(registry, name) && registry[name].source === "registered");
    if (removed.length === 0) return { registry, names: removed };
    const next: Record<string, RegistryEntry<Factory>> = { ...registry };
    for (const name of removed) {
        if (hasOwnName(builtIns, name)) next[name] = entryOf(builtIns[name], "built-in");
        else delete next[name];
    }
    return { registry: Object.freeze(next), names: removed };
}

// What was registered on the instance, as the map the PKC options take: what an instance that replaces this one is
// given, so that it has the same registry
export function registeredFactories<Factory>(registry: Registry<Factory>): Record<string, Factory> {
    const factories: Record<string, Factory> = {};
    for (const [name, entry] of Object.entries(registry)) if (entry.source === "registered") factories[name] = entry.factory;
    return factories;
}
