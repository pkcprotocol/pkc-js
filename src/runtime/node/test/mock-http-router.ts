import http from "node:http";
import { URL } from "node:url";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { bases } from "multiformats/basics";
import { peerIdFromString } from "@libp2p/peer-id";

// From https://specs.ipfs.tech/routing/http-routing-v1

type NormalizedProvider = {
    Schema: string;
    ID: string;
    Addrs: string[];
    Protocols?: string[];
    AgentVersion?: string;
};

type ProviderRecord = {
    provider: NormalizedProvider;
    receivedAt: number;
};

const PROVIDER_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const MAX_PROVIDERS_IN_RESPONSE = 100;
const CACHE_TTL_WITH_RESULTS_SECONDS = 5 * 60;
const CACHE_TTL_NO_RESULTS_SECONDS = 15;
const MAX_CACHE_WINDOW_SECONDS = 24 * 60 * 60;

export type RecordedRequest = {
    method: string;
    url: string;
    timestamp: number;
    headers: http.IncomingHttpHeaders;
    body: string;
};

// How the provider GET handler should misbehave, for fault-tolerance tests (issue #171). Each mode
// emulates a real-world router outage so we can prove one bad router never poisons the merged
// findProviders stream nor slows down a lookup another router can satisfy:
//   - "errorStatus": respond with an HTTP error status (5xx/429/401/...) instead of providers.
//   - "malformed":   respond 200 with a body that is not valid provider JSON (parser throws).
//   - "resetMidResponse": send headers + a partial body then destroy the socket (ECONNRESET).
//   - "blackHole":   accept the connection then never respond and never close it (true hang,
//                    distinct from a "slow" router that eventually replies). The handler still
//                    resolves if the client disconnects so the server can shut down cleanly.
export type MockHttpRouterFaultMode = "errorStatus" | "malformed" | "resetMidResponse" | "blackHole";

export type MockHttpRouterOptions = {
    hostname?: string;
    port?: number;
    // When set, the provider GET handler waits this many ms before responding. Simulates a "slow"
    // router that accepts the connection then stalls (issue #171 reproduction). The delay aborts
    // early if the request is aborted by the client.
    providerGetDelayMs?: number;
    // When set, the provider GET handler misbehaves in the given way instead of serving providers.
    // See MockHttpRouterFaultMode. Applied after providerGetDelayMs, so a fault can also be "slow".
    faultMode?: MockHttpRouterFaultMode;
    // HTTP status code used when faultMode === "errorStatus" (default 500).
    errorStatusCode?: number;
    // Verify provider PUTs as pkc-http-router does (IPIP-0526): each record's Signature over sha256 of its raw
    // Payload bytes with the key in Payload.ID, and Payload.Timestamp at most 24h old and 1h ahead. One bad record
    // rejects the whole request with 403.
    verifySignatures?: boolean;
};

const MAX_PROVIDER_TIMESTAMP_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_PROVIDER_TIMESTAMP_SKEW_MS = 60 * 60 * 1000;
const multibaseDecoders = new Map<string, { decode: (text: string) => Uint8Array }>(
    Object.values(bases).map((base) => [base.prefix as string, base])
);

// The raw text of every `"Payload": {...}` object in a JSON body, in order: a verifier checks the bytes that were
// sent, never a re-serialization of them.
export function extractRawProviderPayloads(body: string): string[] {
    const payloads: string[] = [];
    const marker = /"Payload"\s*:\s*\{/g;
    let match: RegExpExecArray | null;
    while ((match = marker.exec(body))) {
        const start = match.index + match[0].length - 1;
        let depth = 0;
        let inString = false;
        for (let i = start; i < body.length; i++) {
            const char = body[i];
            if (inString) {
                if (char === "\\") i++;
                else if (char === '"') inString = false;
            } else if (char === '"') inString = true;
            else if (char === "{") depth++;
            else if (char === "}" && --depth === 0) {
                payloads.push(body.slice(start, i + 1));
                marker.lastIndex = i + 1;
                break;
            }
        }
    }
    return payloads;
}

const PROVIDERS_PUBLISH_PATH = "/routing/v1/providers";
const PROVIDERS_GET_PREFIX = "/routing/v1/providers/";

export class MockHttpRouter {
    private _server: http.Server;
    private _hostname: string;
    private _port: number;
    private _baseUrl?: string;
    private _providerRecords: Map<string, ProviderRecord[]>;
    private _requests: RecordedRequest[];
    private _providerGetDelayMs: number;
    private _faultMode?: MockHttpRouterFaultMode;
    private _errorStatusCode: number;
    // Count of provider GETs the client disconnected before we finished responding. Lets a test
    // prove that aborting findProviders (subscriber found / maxPeers reached / caller signal)
    // actually cancels the in-flight request to a slow/black-hole router rather than leaking it.
    private _abortedProviderGetCount: number;
    // Concurrency tracking for provider GETs. The delegated-routing client serializes lookups
    // behind an internal per-router request queue (issue #218), so a test that fires N parallel
    // findProviders at a slow router can read the observed in-flight ceiling here to prove the
    // queue is (or is not) the bottleneck.
    private _inFlightProviderGetCount: number;
    private _maxConcurrentProviderGetCount: number;
    private _rejectedProviderPublishKeys = new Set<string>();

    // While true, a provider PUT is answered with a 500 and nothing is stored: a router that is down for
    // announcements. A switch and not a constructor option, so a test can let the router recover.
    rejectProviderPublishes = false;
    private _verifySignatures: boolean;
    private _rejectedProviderPublishCount = 0;
    private _acceptedProviderPublishCount = 0;
    // Counted apart from the request log, which keeps only the last 200 requests: under load the log holds
    // nothing but provider lookups
    private _providerGetCount = 0;

    constructor(options: MockHttpRouterOptions = {}) {
        this._hostname = options.hostname ?? "127.0.0.1";
        this._port = options.port ?? 0;
        this._providerRecords = new Map();
        this._requests = [];
        this._providerGetDelayMs = options.providerGetDelayMs ?? 0;
        this._faultMode = options.faultMode;
        this._errorStatusCode = options.errorStatusCode ?? 500;
        this._abortedProviderGetCount = 0;
        this._inFlightProviderGetCount = 0;
        this._maxConcurrentProviderGetCount = 0;
        this._verifySignatures = options.verifySignatures ?? false;
        this._server = http.createServer((req, res) => {
            this._handleRequest(req, res).catch((error) => {
                if (!res.headersSent) {
                    res.writeHead(500, this._buildCorsHeaders());
                    res.end("Internal Server Error");
                }
                console.error("MockHttpRouter request handling failed", error);
            });
        });
    }

    get url(): string {
        if (!this._baseUrl) throw Error("MockHttpRouter has not been started yet");
        return this._baseUrl;
    }

    get hostname(): string {
        return this._hostname;
    }

    get port(): number {
        return this._port;
    }

    get requests(): RecordedRequest[] {
        return [...this._requests];
    }

    // Number of provider GETs the client disconnected before this router finished responding.
    // > 0 proves an in-flight request to this (slow/black-hole) router was actually cancelled.
    get abortedProviderGetCount(): number {
        return this._abortedProviderGetCount;
    }

    // Highest number of provider GETs that were in flight at the same time. A client whose
    // lookups drain through a serialized request queue pins this at the queue's concurrency
    // regardless of how many lookups were fired in parallel (issue #218).
    get maxConcurrentProviderGetCount(): number {
        return this._maxConcurrentProviderGetCount;
    }

    async start(): Promise<void> {
        if (this._baseUrl) return;
        await new Promise<void>((resolve) => {
            this._server.listen(this._port, this._hostname, resolve);
        });
        const addressInfo = this._server.address();
        if (!addressInfo || typeof addressInfo === "string") throw Error("Unexpected server address info");
        this._port = addressInfo.port;
        this._baseUrl = `http://${this._hostname}:${this._port}`;
    }

    async destroy(): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            this._server.close((error) => (error ? reject(error) : resolve()));
            // A black-hole/slow handler holds its connection open, so close() would otherwise wait
            // for it forever. Force any lingering sockets shut so cleanup always completes.
            this._server.closeAllConnections?.();
        });
        this._baseUrl = undefined;
    }

    // Provider PUTs refused by signature or timestamp verification (verifySignatures)
    get rejectedProviderPublishCount(): number {
        return this._rejectedProviderPublishCount;
    }

    // Provider PUTs that were accepted
    get acceptedProviderPublishCount(): number {
        return this._acceptedProviderPublishCount;
    }

    // Provider lookups (GET /routing/v1/providers/<cid>) received
    get providerGetCount(): number {
        return this._providerGetCount;
    }

    // Lets the process exit while the router is still listening (a router shared by a whole test worker)
    unref(): void {
        this._server.unref();
    }

    clearRequests(): void {
        this._requests = [];
    }

    hasProvidersFor(cid: string): boolean {
        return this._getActiveProviders(cid).length > 0;
    }

    // Whether an announcement of this CID arrived while rejectProviderPublishes was on, and so was lost.
    wasProviderPublishRejectedFor(cid: string): boolean {
        return this._getCidVariants(cid).some((variant) => this._rejectedProviderPublishKeys.has(variant));
    }

    getProvidersFor(cid: string): any[] {
        return this._getActiveProviders(cid).map((record) => this._cloneProvider(record.provider));
    }

    private async _handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const body = await this._readBody(req);
        this._recordRequest(req, body);

        const corsHeaders = this._buildCorsHeaders();
        if (req.method === "OPTIONS") {
            res.writeHead(204, {
                ...corsHeaders,
                "Content-Length": "0"
            });
            res.end();
            return;
        }

        const requestUrl = this._buildUrl(req);
        if (req.method === "PUT" && this._isProvidersPublishPath(requestUrl.pathname)) {
            if (this._verifySignatures) {
                const refusal = await this._verifyProviderPublish(body.toString("utf8"));
                if (refusal) {
                    this._rejectedProviderPublishCount++;
                    res.writeHead(403, { ...corsHeaders, "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: refusal }));
                    return;
                }
            }
            this._handleProviderPublish(body, res, corsHeaders);
            return;
        }
        if (req.method === "GET" && this._isProvidersGetPath(requestUrl.pathname)) {
            this._providerGetCount++;
            await this._handleProviderGet(requestUrl, res, corsHeaders);
            return;
        }
        res.writeHead(501, corsHeaders);
        res.end("Not Implemented");
    }

    private _buildCorsHeaders(): Record<string, string> {
        return {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET,PUT,OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type,Accept"
        };
    }

    private _buildUrl(req: http.IncomingMessage): URL {
        const host = req.headers.host ?? `${this._hostname}:${this._port}`;
        return new URL(req.url ?? "/", `http://${host}`);
    }

    private _recordRequest(req: http.IncomingMessage, body: Buffer) {
        this._requests.push({
            method: req.method ?? "GET",
            url: req.url ?? "/",
            timestamp: Date.now(),
            headers: { ...req.headers },
            body: body.toString("utf8")
        });
        const MAX_LOGGED_REQUESTS = 200;
        if (this._requests.length > MAX_LOGGED_REQUESTS) this._requests.shift();
    }

    private async _readBody(req: http.IncomingMessage): Promise<Buffer> {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        }
        return Buffer.concat(chunks);
    }

    private _isProvidersPublishPath(pathname: string) {
        return pathname === PROVIDERS_PUBLISH_PATH || pathname === `${PROVIDERS_PUBLISH_PATH}/`;
    }

    private _isProvidersGetPath(pathname: string) {
        return pathname.startsWith(PROVIDERS_GET_PREFIX) && pathname.length > PROVIDERS_GET_PREFIX.length;
    }

    // Why the request is refused, or undefined when every record in it verifies
    private async _verifyProviderPublish(body: string): Promise<string | undefined> {
        let parsed: { Providers?: { Signature?: unknown; Payload?: { ID?: unknown; Timestamp?: unknown } }[] } | null;
        try {
            parsed = JSON.parse(body);
        } catch {
            return "invalid_json";
        }
        // Not a provider publish at all: _handleProviderPublish answers 400
        if (!parsed || !Array.isArray(parsed.Providers)) return undefined;
        const providers = parsed.Providers;
        const rawPayloads = extractRawProviderPayloads(body);
        if (rawPayloads.length !== providers.length) return "payload_count_mismatch";
        for (const [index, provider] of providers.entries()) {
            const { Signature: signature, Payload: payload } = provider;
            if (typeof signature !== "string" || signature.length < 2) return "missing_signature";
            if (typeof payload?.ID !== "string") return "missing_id";
            if (typeof payload.Timestamp !== "number") return "missing_timestamp";
            const ageMs = Date.now() - payload.Timestamp;
            if (ageMs > MAX_PROVIDER_TIMESTAMP_AGE_MS || ageMs < -MAX_PROVIDER_TIMESTAMP_SKEW_MS) return "timestamp_out_of_range";
            const decoder = multibaseDecoders.get(signature[0]);
            if (!decoder) return "unknown_multibase";
            const publicKey = peerIdFromString(payload.ID).publicKey;
            if (!publicKey) return "peer_id_has_no_public_key";
            const digest = (await sha256.digest(new TextEncoder().encode(rawPayloads[index]))).digest;
            if (!(await publicKey.verify(digest, decoder.decode(signature)))) return "invalid_signature";
        }
        return undefined;
    }

    private _handleProviderPublish(bodyBuffer: Buffer, res: http.ServerResponse, corsHeaders: Record<string, string>) {
        let parsedBody: any;
        try {
            parsedBody = JSON.parse(bodyBuffer.toString("utf8") || "{}");
        } catch {
            res.writeHead(400, { ...corsHeaders, "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid JSON payload" }));
            return;
        }

        if (!parsedBody || !Array.isArray(parsedBody.Providers)) {
            res.writeHead(400, { ...corsHeaders, "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Providers array is required" }));
            return;
        }

        if (this.rejectProviderPublishes) {
            for (const provider of parsedBody.Providers) {
                const keys: unknown = provider?.Payload?.Keys;
                if (!Array.isArray(keys)) continue;
                for (const key of keys) if (typeof key === "string" && key) this._rejectedProviderPublishKeys.add(key);
            }
            res.writeHead(500, { ...corsHeaders, "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Router is rejecting announcements" }));
            return;
        }

        let storedCount = 0;
        const now = Date.now();
        for (const provider of parsedBody.Providers) {
            const keys: unknown = provider?.Payload?.Keys;
            if (!Array.isArray(keys)) continue;
            for (const key of keys) {
                if (typeof key !== "string" || !key) continue;
                if (this._addProviderRecord(key, provider, now)) {
                    storedCount++;
                }
            }
        }

        this._acceptedProviderPublishCount++;
        res.writeHead(200, { ...corsHeaders, "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, stored: storedCount }));
    }

    // Seed a provider record for a CID directly, without going through the HTTP publish path.
    // Used by tests that need a "good" router which immediately serves a known provider.
    addProviderForTesting(cid: string, provider: { ID: string; Addrs: string[]; Protocols?: string[] }): void {
        this._addProviderRecord(cid, { ID: provider.ID, Addrs: provider.Addrs, Protocols: provider.Protocols }, Date.now());
    }

    // Wait up to `delayMs` (or forever when delayMs is null, i.e. a black hole) before continuing.
    // Resolves true if the client disconnected first — keyed off the response lifecycle, NOT the
    // request body stream whose "close" fires as soon as the GET body is drained. Records the
    // disconnect so a test can assert the in-flight request was cancelled.
    private _stallUntilDelayOrClientGone(res: http.ServerResponse, delayMs: number | null): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const settle = (clientGone: boolean) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                res.off("close", onClose);
                resolve(clientGone);
            };
            const onClose = () => {
                if (!res.writableEnded) {
                    this._abortedProviderGetCount++;
                    settle(true);
                }
            };
            res.once("close", onClose);
            timer = delayMs === null ? undefined : setTimeout(() => settle(false), delayMs);
        });
    }

    private async _handleProviderGet(url: URL, res: http.ServerResponse, corsHeaders: Record<string, string>) {
        this._inFlightProviderGetCount++;
        this._maxConcurrentProviderGetCount = Math.max(this._maxConcurrentProviderGetCount, this._inFlightProviderGetCount);
        try {
            await this._handleProviderGetInner(url, res, corsHeaders);
        } finally {
            this._inFlightProviderGetCount--;
        }
    }

    private async _handleProviderGetInner(url: URL, res: http.ServerResponse, corsHeaders: Record<string, string>) {
        // A black hole accepts the connection then never responds and never closes it — it only
        // unblocks when the client disconnects. Distinct from "slow", which eventually replies.
        if (this._faultMode === "blackHole") {
            await this._stallUntilDelayOrClientGone(res, null);
            return;
        }
        if (this._providerGetDelayMs > 0) {
            // Stall before responding to emulate a slow/hanging router, then fall through to the
            // normal (or fault) response once the delay elapses.
            const clientGone = await this._stallUntilDelayOrClientGone(res, this._providerGetDelayMs);
            if (clientGone) return;
        }
        // Fault injection: misbehave instead of serving providers, to prove one bad router neither
        // throws out of the merged findProviders stream nor slows a lookup another router satisfies.
        if (this._faultMode === "errorStatus") {
            res.writeHead(this._errorStatusCode, { ...corsHeaders, "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `synthetic ${this._errorStatusCode}` }));
            return;
        }
        if (this._faultMode === "malformed") {
            // Valid 200 + content-type but a body the provider-record parser cannot read.
            res.writeHead(200, { ...corsHeaders, "Content-Type": "application/json" });
            res.end("{ this is not valid provider json ]]]");
            return;
        }
        if (this._faultMode === "resetMidResponse") {
            // Send headers and a partial body, then abruptly destroy the socket (ECONNRESET) so the
            // client throws mid-stream rather than on connect.
            res.writeHead(200, { ...corsHeaders, "Content-Type": "application/json" });
            res.write('{ "Providers": [');
            res.socket?.destroy();
            return;
        }
        const cid = decodeURIComponent(url.pathname.slice(PROVIDERS_GET_PREFIX.length)).replace(/\/+$/, "");
        if (!cid) {
            res.writeHead(400, { ...corsHeaders, "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "CID path parameter is required" }));
            return;
        }

        const activeProviders = this._getActiveProviders(cid);
        if (!activeProviders.length) {
            this._writeProvidersResponse(res, corsHeaders, [], 404);
            return;
        }

        const filteredProviders = this._filterProviders(activeProviders, url.searchParams);
        if (!filteredProviders.length) {
            this._writeProvidersResponse(res, corsHeaders, [], 404);
            return;
        }

        this._writeProvidersResponse(res, corsHeaders, filteredProviders, 200);
    }

    private _filterProviders(records: ProviderRecord[], searchParams: URLSearchParams): ProviderRecord[] {
        const filterAddrsParam = searchParams.get("filter-addrs");
        const filterProtocolsParam = searchParams.get("filter-protocols");

        const results: ProviderRecord[] = [];
        for (const record of records) {
            const providerCopy = this._cloneProvider(record.provider);
            if (filterAddrsParam && !this._filterAddrs(providerCopy, filterAddrsParam)) continue;
            if (filterProtocolsParam && !this._filterProtocols(providerCopy, filterProtocolsParam)) continue;
            results.push({ provider: providerCopy, receivedAt: record.receivedAt });
            if (results.length >= MAX_PROVIDERS_IN_RESPONSE) break;
        }
        return results;
    }

    private _filterAddrs(provider: any, filterParam: string): boolean {
        const addrsInfo = this._getAddrsReference(provider);
        const addrs = addrsInfo?.addrs ?? [];
        const { positive, negative, includeUnknown } = this._parseFilterParam(filterParam);

        if (!addrs.length) {
            return includeUnknown;
        }

        const filteredAddrs = addrs.filter((address: string) => this._addrMatches(address, positive, negative));
        if (!filteredAddrs.length) {
            if (includeUnknown) {
                addrsInfo?.assign([]);
                return true;
            }
            return false;
        }
        addrsInfo?.assign(filteredAddrs);
        return true;
    }

    private _filterProtocols(provider: any, filterParam: string): boolean {
        const rawFilters = filterParam
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
            .map((value) => value.toLowerCase());
        if (!rawFilters.length) return true;

        const includeUnknown = rawFilters.includes("unknown");
        const normalizedFilters = rawFilters.filter((value) => value !== "unknown");

        const providerProtocols = this._getProviderProtocols(provider);
        if (!providerProtocols.length) {
            return includeUnknown;
        }
        if (!normalizedFilters.length) {
            return true;
        }
        return providerProtocols.some((protocol) => normalizedFilters.includes(protocol));
    }

    private _writeProvidersResponse(
        res: http.ServerResponse,
        corsHeaders: Record<string, string>,
        providers: ProviderRecord[],
        statusCode: 200 | 404
    ) {
        const hasResults = providers.length > 0;
        const lastModified = hasResults ? this._getLatestTimestamp(providers) : Date.now();
        const ttlSeconds = hasResults ? CACHE_TTL_WITH_RESULTS_SECONDS : CACHE_TTL_NO_RESULTS_SECONDS;

        res.writeHead(statusCode, {
            ...corsHeaders,
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${ttlSeconds}, stale-while-revalidate=${MAX_CACHE_WINDOW_SECONDS}, stale-if-error=${MAX_CACHE_WINDOW_SECONDS}`,
            "Last-Modified": new Date(lastModified).toUTCString(),
            Vary: "Accept"
        });
        const payloadProviders = providers.map((record) => record.provider);
        res.end(
            JSON.stringify({
                Providers: payloadProviders.length ? payloadProviders : null
            })
        );
    }

    private _getLatestTimestamp(providers: ProviderRecord[]): number {
        let latest = 0;
        for (const record of providers) {
            latest = Math.max(latest, record.receivedAt);
        }
        return latest || Date.now();
    }

    private _getAddrsReference(provider: any): { addrs: string[]; assign: (value: string[]) => void } | null {
        if (Array.isArray(provider?.Payload?.Addrs)) {
            return {
                addrs: provider.Payload.Addrs,
                assign: (value: string[]) => {
                    provider.Payload.Addrs = value;
                }
            };
        }
        if (Array.isArray(provider?.Addrs)) {
            return {
                addrs: provider.Addrs,
                assign: (value: string[]) => {
                    provider.Addrs = value;
                }
            };
        }
        return null;
    }

    private _addrMatches(address: string, positive: string[], negative: string[]): boolean {
        const normalized = address.toLowerCase();
        if (negative.some((protocol) => normalized.includes(protocol))) {
            return false;
        }
        if (!positive.length) return true;
        return positive.some((protocol) => normalized.includes(protocol));
    }

    private _parseFilterParam(filterParam: string) {
        const rawFilters = filterParam
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean);
        const positive: string[] = [];
        const negative: string[] = [];
        let includeUnknown = false;
        for (const item of rawFilters) {
            if (item.startsWith("!")) {
                negative.push(item.slice(1).toLowerCase());
            } else if (item.toLowerCase() === "unknown") {
                includeUnknown = true;
            } else {
                positive.push(item.toLowerCase());
            }
        }
        return { positive, negative, includeUnknown };
    }

    private _getProviderProtocols(provider: any): string[] {
        const fromArray = provider?.Protocols ?? provider?.Payload?.Protocols;
        if (Array.isArray(fromArray)) {
            return fromArray.map((protocol: string) => protocol?.toLowerCase()).filter(Boolean);
        }
        const protocol = provider?.Protocol ?? provider?.Payload?.Protocol;
        if (typeof protocol === "string") {
            return [protocol.toLowerCase()];
        }
        return [];
    }

    private _addProviderRecord(cid: string, provider: any, receivedAt: number): boolean {
        const normalizedProvider = this._normalizeProvider(provider);
        if (!normalizedProvider) return false;
        const record: ProviderRecord = { provider: normalizedProvider, receivedAt };
        const existing = this._providerRecords.get(cid) ?? [];
        const active = existing.filter(
            (entry) => receivedAt - entry.receivedAt <= PROVIDER_TTL_MS && entry.provider.ID !== normalizedProvider.ID
        );
        active.unshift(record);
        this._providerRecords.set(cid, active.slice(0, MAX_PROVIDERS_IN_RESPONSE));
        return true;
    }

    private _getActiveProviders(cid: string): ProviderRecord[] {
        const now = Date.now();
        const variants = this._getCidVariants(cid);
        const results: ProviderRecord[] = [];
        for (const variant of variants) {
            const records = this._providerRecords.get(variant);
            if (!records?.length) continue;
            const active = records.filter((record) => now - record.receivedAt <= PROVIDER_TTL_MS);
            if (active.length !== records.length) {
                this._providerRecords.set(variant, active);
            }
            results.push(...active);
        }
        return results;
    }

    private _getCidVariants(cid: string): string[] {
        const variants = new Set<string>([cid]);
        try {
            const parsed = CID.parse(cid);
            variants.add(parsed.toV1().toString());
            try {
                variants.add(parsed.toV0().toString());
            } catch {
                // CID cannot be converted to v0 (non-dagpb), ignore
            }
            if (parsed.code !== 0x55) {
                variants.add(CID.createV1(0x55, parsed.multihash).toString());
            }
        } catch {
            // not a valid CID, fall back to original string only
        }
        return [...variants];
    }

    private _normalizeProvider(provider: any): NormalizedProvider | null {
        const payload = provider?.Payload ?? {};
        const idCandidate = typeof payload.ID === "string" && payload.ID ? payload.ID : provider?.ID;
        const id = typeof idCandidate === "string" && idCandidate ? idCandidate : undefined;
        if (!id) return null;

        const addrs = this._extractAddrs(provider);
        if (!addrs.length) return null;

        const protocols = this._getProviderProtocols(provider);
        const normalizedProtocols = protocols.length ? Array.from(new Set(protocols)) : undefined;

        const normalized: NormalizedProvider = {
            Schema: "peer",
            ID: id,
            Addrs: addrs
        };
        if (normalizedProtocols?.length) normalized.Protocols = normalizedProtocols;

        const agentVersion = payload.AgentVersion ?? provider?.AgentVersion;
        if (typeof agentVersion === "string" && agentVersion) {
            normalized.AgentVersion = agentVersion;
        }

        return normalized;
    }

    private _extractAddrs(provider: any): string[] {
        const payloadAddrs = Array.isArray(provider?.Payload?.Addrs) ? provider.Payload.Addrs : [];
        const rootAddrs = Array.isArray(provider?.Addrs) ? provider.Addrs : [];
        const all = [...payloadAddrs, ...rootAddrs];
        const normalized = all.map((addr) => (typeof addr === "string" ? addr : null)).filter((addr): addr is string => Boolean(addr));
        return normalized.filter((addr, index) => normalized.indexOf(addr) === index);
    }

    private _cloneProvider(provider: any): any {
        return JSON.parse(JSON.stringify(provider ?? {}));
    }
}
