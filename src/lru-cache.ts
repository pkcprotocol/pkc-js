// A least-recently-used cache whose memory follows what is stored in it (issue #607).
//
// The `lru-cache` package allocates for its full `max` when it is constructed: a key array, a value array, two index
// arrays, and with a `ttl` two more arrays of `max` numbers. A started community holds five caches of 1,000 entries
// for its challenge exchanges, so 10,000 idle communities held 1.6 GB of arrays that had never stored anything. This
// one allocates per entry: a Map from key to a node, and the nodes linked from the most to the least recently used.
// An empty cache is an empty Map, whatever its `max`.
//
// The order is kept in the links and not in the Map's own insertion order. Removing the first key of a Map over and
// over, which is what evicting from a full cache would be, leaves V8 a longer run of deleted slots to step over each
// time: a million sets on a full cache of 100,000 took 23 s that way, and take a fraction of a second with links.
//
// It has the options and methods pkc-js uses, with the behaviour `lru-cache` gave them:
//   - `max` entries at most; storing one more removes the least recently used;
//   - `ttl` in milliseconds, counted from when the entry was last set. `get` does not extend it. `set` can give one
//     entry a ttl of its own;
//   - no timers: an expired entry is removed when it is looked up with `get`, and is otherwise kept until it is
//     evicted for space. `has`, `values` and `forEach` do not report it; `size` counts it. `get` with `allowStale`
//     returns the expired value that one time, and removes it all the same.
//
// Dependency-free on purpose: it is imported by code of both the node and the browser build.

type Node<K, V> = {
    key: K;
    value: V;
    expiresAt: number;
    moreRecent: Node<K, V> | undefined;
    lessRecent: Node<K, V> | undefined;
};

const NEVER_EXPIRES = Infinity;

export class LRUCache<K, V> {
    readonly max: number;
    readonly ttl: number | undefined;
    private readonly _nodes = new Map<K, Node<K, V>>();
    private _mostRecent: Node<K, V> | undefined;
    private _leastRecent: Node<K, V> | undefined;

    constructor({ max, ttl }: { max: number; ttl?: number }) {
        if (!Number.isInteger(max) || max <= 0) throw new TypeError(`LRUCache: max must be a positive integer, got ${max}`);
        if (ttl !== undefined && (!Number.isFinite(ttl) || ttl <= 0))
            throw new TypeError(`LRUCache: ttl must be a positive number, got ${ttl}`);
        this.max = max;
        this.ttl = ttl;
    }

    // The number of entries held, expired ones that were not looked up since included
    get size(): number {
        return this._nodes.size;
    }

    get(key: K, options?: { allowStale?: boolean }): V | undefined {
        const node = this._nodes.get(key);
        if (node === undefined) return undefined;
        if (this._isExpired(node)) {
            this._remove(node);
            return options?.allowStale ? node.value : undefined;
        }
        this._moveToMostRecent(node);
        return node.value;
    }

    // Does not count as a use
    has(key: K): boolean {
        const node = this._nodes.get(key);
        return node !== undefined && !this._isExpired(node);
    }

    set(key: K, value: V, options?: { ttl?: number }): this {
        const ttl = options?.ttl ?? this.ttl;
        const expiresAt = ttl === undefined ? NEVER_EXPIRES : performance.now() + ttl;
        const existing = this._nodes.get(key);
        if (existing) {
            existing.value = value;
            existing.expiresAt = expiresAt;
            this._moveToMostRecent(existing);
            return this;
        }
        if (this._nodes.size >= this.max && this._leastRecent) this._remove(this._leastRecent);
        const node: Node<K, V> = { key, value, expiresAt, moreRecent: undefined, lessRecent: undefined };
        this._nodes.set(key, node);
        this._linkAsMostRecent(node);
        return this;
    }

    // Milliseconds an entry has left: 0 for a key that is not held, Infinity for an entry that never expires, and
    // negative for an expired entry that nothing removed yet
    getRemainingTTL(key: K): number {
        const node = this._nodes.get(key);
        if (node === undefined) return 0;
        return node.expiresAt === NEVER_EXPIRES ? Infinity : node.expiresAt - performance.now();
    }

    delete(key: K): boolean {
        const node = this._nodes.get(key);
        if (node === undefined) return false;
        this._remove(node);
        return true;
    }

    clear(): void {
        this._nodes.clear();
        this._mostRecent = undefined;
        this._leastRecent = undefined;
    }

    // Most recently used first, as `lru-cache` gives them
    *values(): Generator<V, void, undefined> {
        for (const node of this._liveNodesMostRecentFirst()) yield node.value;
    }

    forEach(callback: (value: V, key: K, cache: this) => void): void {
        for (const node of this._liveNodesMostRecentFirst()) callback(node.value, node.key, this);
    }

    private _isExpired(node: Node<K, V>): boolean {
        return node.expiresAt !== NEVER_EXPIRES && performance.now() > node.expiresAt;
    }

    // A copy, so that the caller may change the cache while it goes through it
    private _liveNodesMostRecentFirst(): Node<K, V>[] {
        const live: Node<K, V>[] = [];
        for (let node = this._mostRecent; node; node = node.lessRecent) if (!this._isExpired(node)) live.push(node);
        return live;
    }

    private _linkAsMostRecent(node: Node<K, V>): void {
        node.moreRecent = undefined;
        node.lessRecent = this._mostRecent;
        if (this._mostRecent) this._mostRecent.moreRecent = node;
        this._mostRecent = node;
        if (!this._leastRecent) this._leastRecent = node;
    }

    private _unlink(node: Node<K, V>): void {
        if (node.moreRecent) node.moreRecent.lessRecent = node.lessRecent;
        else this._mostRecent = node.lessRecent;
        if (node.lessRecent) node.lessRecent.moreRecent = node.moreRecent;
        else this._leastRecent = node.moreRecent;
        node.moreRecent = undefined;
        node.lessRecent = undefined;
    }

    private _moveToMostRecent(node: Node<K, V>): void {
        if (this._mostRecent === node) return;
        this._unlink(node);
        this._linkAsMostRecent(node);
    }

    private _remove(node: Node<K, V>): void {
        this._unlink(node);
        this._nodes.delete(node.key);
    }
}
