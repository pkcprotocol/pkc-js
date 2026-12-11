// Announces this node as a provider of CIDs to delegated HTTP routers, the way Kubo does (issue #708). Self-contained
// on purpose: no pkc-js imports, so it can move to its own package before #708 merges (bitsocialnet/pubsub-voting#78
// is to use that package too). Ported from @bitsocial/pubsub-voting's src/transport/announce, with its gaps fixed.
//
// Wire format, exactly what Kubo (boxo v0.43.0 routing/http/client, ProvideBitswap) sends:
//
//   PUT {router}/routing/v1/providers/
//   {"Providers":[{"Schema":"bitswap","Protocol":"transport-bitswap","Signature":"m<base64>",
//                  "Payload":{"Keys":[...],"Timestamp":<unix ms>,"AdvisoryTTL":<ns>,"ID":"<peer id>","Addrs":[...]}}]}
//
// The signature is the libp2p private key's signature over sha256 of the exact Payload bytes, multibase base64. A
// verifying router (pkc-http-router) locates the Payload's byte range in the raw body and verifies those bytes, so the
// payload is serialized once and spliced into the body unchanged. At most 100 keys per request, Kubo's default
// ("servers might not accept more than 100").

import { base64 } from "multiformats/bases/base64";
import { sha256 } from "multiformats/hashes/sha2";

export const DEFAULT_PROVIDE_BATCH_SIZE = 100;
export const DEFAULT_ROUTER_TIMEOUT_MS = 10_000;
// What Kubo announces (boxo contentrouter: 24h). pkc-http-router keeps a record 24h from receipt whatever this says.
export const DEFAULT_ADVISORY_TTL_MS = 24 * 60 * 60 * 1000;

export interface ProviderSigner {
    sign(data: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

export interface ProviderRecordInput {
    peerId: string;
    addrs: readonly string[];
    keys: readonly string[];
    timestampMs: number;
    advisoryTtlMs: number;
}

// The request body as the exact string to send. A string, not an object: the signature covers the Payload substring
// inside it, and re-serializing anything would break it.
export async function buildSignedProvidersBody(record: ProviderRecordInput, signer: ProviderSigner): Promise<string> {
    // Key order is boxo's struct order. Go marshals a time.Duration as nanoseconds; ms * 1e6 stays exact below 2^53
    // for anything under ~104 days.
    const payloadJson = JSON.stringify({
        Keys: record.keys,
        Timestamp: record.timestampMs,
        AdvisoryTTL: record.advisoryTtlMs * 1_000_000,
        ID: record.peerId,
        Addrs: record.addrs
    });
    const digest = (await sha256.digest(new TextEncoder().encode(payloadJson))).digest;
    const signature = base64.encode(await signer.sign(digest));
    return `{"Providers":[{"Schema":"bitswap","Protocol":"transport-bitswap","Signature":${JSON.stringify(signature)},"Payload":${payloadJson}}]}`;
}

// ---- Which addresses go in a record ----

const UNSPECIFIED_IP4 = "0.0.0.0";
const UNSPECIFIED_IP6 = "::";

function isPrivateIp4(ip: string): boolean {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
    const [a, b] = parts as [number, number, number, number];
    return (
        a === 0 || // "this network" (the exact unspecified address is handled by the callers)
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b < 128) || // CGNAT
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b < 32) ||
        (a === 192 && b === 168)
    );
}

function isPrivateIp6(ip: string): boolean {
    const lower = ip.toLowerCase();
    if (lower === UNSPECIFIED_IP6 || lower === "::1") return true;
    return /^fe[89ab]/.test(lower) || /^f[cd]/.test(lower); // link-local, unique-local
}

// Public /ip4 and /ip6 addresses, DNS addresses (AutoTLS WSS addresses travel this way), and exactly-unspecified
// addresses, which pkc-http-router rewrites to the IP it saw the request come from.
export function announceableAddrs(addrs: readonly string[]): string[] {
    return addrs.filter((addr) => {
        const [, proto, value] = addr.split("/");
        if (proto === undefined || value === undefined) return false;
        if (proto === "dns4" || proto === "dns6" || proto === "dnsaddr" || proto === "dns") return true;
        if (proto === "ip4") return value === UNSPECIFIED_IP4 || !isPrivateIp4(value);
        if (proto === "ip6") return value.toLowerCase() === UNSPECIFIED_IP6 || !isPrivateIp6(value);
        return false;
    });
}

// For a node with no announceable address: its non-loopback interface addresses with the IP swapped for the
// unspecified address of its family, so the router fills in the IP it observed. libp2p never reports a wildcard
// itself, and withholds a public interface address until AutoNAT confirms it.
export function sentinelAddrs(addrs: readonly string[]): string[] {
    const sentinels = new Set<string>();
    for (const addr of addrs) {
        const parts = addr.split("/");
        const [, proto, value] = parts;
        if (proto === undefined || value === undefined) continue;
        if (proto === "ip4" && value !== UNSPECIFIED_IP4 && value.split(".")[0] !== "127")
            sentinels.add(["", proto, UNSPECIFIED_IP4, ...parts.slice(3)].join("/"));
        else if (proto === "ip6" && !["::", "::1"].includes(value.toLowerCase()))
            sentinels.add(["", proto, UNSPECIFIED_IP6, ...parts.slice(3)].join("/"));
    }
    return [...sentinels];
}

const stripPeerIdSuffix = (addr: string, peerId: string) =>
    addr.endsWith(`/p2p/${peerId}`) ? addr.slice(0, -`/p2p/${peerId}`.length) : addr;

// Public addresses when there are any, as Kubo does; else the rewrite sentinels; else every address (a node listening
// on loopback only, as in tests, where the router is local too).
export function addrsForProviderRecord(addrs: readonly string[], peerId: string): string[] {
    const withoutPeerId = [...new Set(addrs.map((addr) => stripPeerIdSuffix(addr, peerId)))];
    const announceable = announceableAddrs(withoutPeerId);
    if (announceable.length > 0) return announceable;
    const sentinels = sentinelAddrs(withoutPeerId);
    if (sentinels.length > 0) return sentinels;
    return withoutPeerId;
}

// ---- Sending ----

export interface HttpRouterProviderOptions {
    signer: ProviderSigner;
    peerId: string;
    // Read on every announce: the node's addresses change (AutoTLS, AutoNAT, a new listener)
    getAddrs: () => readonly string[];
    routers: readonly string[];
    batchSize?: number;
    routerTimeoutMs?: number;
    advisoryTtlMs?: number;
    fetch?: typeof globalThis.fetch;
}

export interface ProvideResult {
    keys: number;
    requests: number;
    failures: { router: string; error: unknown }[];
}

export class HttpRouterProvider {
    readonly requestsSent = { ok: 0, failed: 0 };
    private readonly options: Required<Omit<HttpRouterProviderOptions, "fetch">> & { fetch: typeof globalThis.fetch };

    constructor(options: HttpRouterProviderOptions) {
        this.options = {
            batchSize: DEFAULT_PROVIDE_BATCH_SIZE,
            routerTimeoutMs: DEFAULT_ROUTER_TIMEOUT_MS,
            advisoryTtlMs: DEFAULT_ADVISORY_TTL_MS,
            fetch: globalThis.fetch,
            ...options
        };
    }

    // Announces `cids` to every router: chunks of batchSize, routers in parallel, each router's chunks one after the
    // other. Never throws: a router that fails is reported in the result, and the next announce covers it.
    async provide(cids: readonly string[]): Promise<ProvideResult> {
        const keys = [...new Set(cids)];
        const result: ProvideResult = { keys: keys.length, requests: 0, failures: [] };
        if (keys.length === 0 || this.options.routers.length === 0) return result;
        const addrs = addrsForProviderRecord(this.options.getAddrs(), this.options.peerId);
        const chunks: string[][] = [];
        for (let i = 0; i < keys.length; i += this.options.batchSize) chunks.push(keys.slice(i, i + this.options.batchSize));
        await Promise.all(
            this.options.routers.map(async (router) => {
                for (const chunk of chunks) {
                    result.requests++;
                    try {
                        const body = await buildSignedProvidersBody(
                            {
                                peerId: this.options.peerId,
                                addrs,
                                keys: chunk,
                                timestampMs: Date.now(),
                                advisoryTtlMs: this.options.advisoryTtlMs
                            },
                            this.options.signer
                        );
                        await this.put(router, body);
                        this.requestsSent.ok++;
                    } catch (error) {
                        this.requestsSent.failed++;
                        result.failures.push({ router, error });
                    }
                }
            })
        );
        return result;
    }

    private async put(router: string, body: string): Promise<void> {
        const endpoint = `${router.replace(/\/+$/, "")}/routing/v1/providers/`;
        const res = await this.options.fetch(endpoint, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body,
            signal: AbortSignal.timeout(this.options.routerTimeoutMs)
        });
        // Drained so the connection can be reused; the ProvideResults echo carries nothing acted on
        const text = await res.text().catch(() => "");
        if (!res.ok) throw new Error(`Router ${endpoint} answered ${res.status}: ${text.slice(0, 200)}`);
    }
}
