import { z } from "zod";
import { parseIpfsRawOptionToIpfsOptions } from "./util.js";
import { UserAgentSchema } from "./schema/schema.js";
import version from "./version.js";
import type { libp2pDefaults } from "@helia/libp2p";
import { createHelia } from "helia";
import type { KuboRpcClientCreateOption } from "./util.js";
import type { ChallengeFileFactoryInput, PageSortFileFactoryInput } from "./community/types.js";
import type { Logger } from "@pkcprotocol/pkc-logger";

// This file will have misc schemas, as well as PKC class schema

export const ChainTickerSchema = z.string().min(1);

export { nonNegativeIntStringSchema } from "./schema/schema.js";

export const Uint8ArraySchema = z.custom<Uint8Array<ArrayBufferLike>>(
    (value): value is Uint8Array<ArrayBufferLike> => value instanceof Uint8Array,
    { message: "Expected Uint8Array" }
);

const IpfsGatewayUrlSchema = z.url().startsWith("http", "IPFS gateway URL must start with http:// or https://");

const RpcUrlSchema = z.url().startsWith("ws", "PKC RPC URL must start with ws:// or wss://"); // Optional websocket URLs of PKC RPC servers, required to run a community from a browser/electron/webview

const KuboRpcCreateClientOptionSchema = z.custom<KuboRpcClientCreateOption>(); // Kubo-rpc-client library will do the validation for us

const DirectoryPathSchema = z.string(); // TODO add validation for path

export interface NameResolverInterface {
    key: string;
    provider: string;
    // `log` is the caller's child under `name-resolver:<key>`, tagged with the `name` being resolved (issues #493,
    // #625). Always passed; a resolver may ignore it
    resolve: (opts: {
        name: string;
        abortSignal?: AbortSignal;
        log: Logger;
    }) => Promise<{ publicKey: string; [key: string]: string } | undefined>;
    canResolve: (opts: { name: string }) => boolean;
    // The one spelling of a name this resolver can resolve, as its naming system defines it (ENSIP-15 for .bso).
    // Synchronous and local, no network. Returns `name` unchanged when it is already normalized, and throws when it
    // has no normalized spelling. pkc-js only tests `normalize({ name }) === name`, it never rewrites a name, and it
    // never calls resolve() with a name that fails the test. Issue #673.
    normalize: (opts: { name: string }) => string;
    // `log` is the instance's child under `name-resolver:<key>`, with no `name` tag (issue #625)
    destroy?: (opts: { log: Logger }) => Promise<void>;
}

// Per-call cache freshness control. Modeled on HTTP Cache-Control: max-age request directive (RFC 9111 §5.2.1.1).
//   undefined → use cache freely (no freshness threshold)
//   0         → bypass cache, always re-resolve
//   N         → use cache entry only if it is younger than N seconds
export const NameResolveCacheOptionsSchema = z.object({
    maxAge: z.number().int().nonnegative().optional()
});
export type NameResolveCacheOptions = z.infer<typeof NameResolveCacheOptionsSchema>;

// z.custom() preserves the original object (including class instances) — z.object() would strip unknown keys and break class-based resolvers
export const NameResolverSchema = z.custom<NameResolverInterface>(
    (val) => {
        if (val == null || typeof val !== "object") return false;
        const v = val as Record<string, unknown>;
        return (
            typeof v.key === "string" &&
            v.key.length > 0 &&
            typeof v.resolve === "function" &&
            typeof v.canResolve === "function" &&
            typeof v.normalize === "function" &&
            typeof v.provider === "string" &&
            v.provider.length > 0 &&
            (v.destroy === undefined || typeof v.destroy === "function")
        );
    },
    {
        message:
            "Invalid name resolver: must have key (string), resolve (function), canResolve (function), normalize (function), provider (string), and optionally destroy (function)"
    }
);

// Serialized variant without function props — for RPC transport where functions can't survive JSON serialization
export const NameResolverSerializedSchema = z.object({
    key: z.string().min(1),
    provider: z.string().min(1)
});

const TransformKuboRpcClientOptionsSchema = KuboRpcCreateClientOptionSchema.array().transform((options) =>
    options.map(parseIpfsRawOptionToIpfsOptions)
);

const ParsedKuboRpcClientOptionsSchema = z.custom<z.output<typeof TransformKuboRpcClientOptionsSchema>>();

// I guess {libp2pOptions, heliaOptions, key} for now, this way we can experiment with passing any config to libp2pJsClientOptions. we can test different libp2p transport and stuff like that

// `http` is excluded: the libp2p-js client composes helia without its HTTP components (public
// trustless gateways / delegated routers) and would silently ignore it. See helia-for-pkc.ts.
type heliaOptions = Omit<NonNullable<Parameters<typeof createHelia>[0]>, "http">;
type libp2pDefaultOptions = ReturnType<typeof libp2pDefaults>;
// helia-for-pkc spreads `libp2pOptions.services` ON TOP of its own explicit service map, so
// callers may pass any subset of the default services — or additional ones (e.g. tests injecting
// a circuit-relay server) — rather than the full map the helia default type demands.
type libp2pOptions = Partial<Omit<libp2pDefaultOptions, "services">> & {
    services?: Partial<libp2pDefaultOptions["services"]> & Record<string, unknown>;
};

export const PKCUserOptionBaseSchema = z.object({
    ipfsGatewayUrls: IpfsGatewayUrlSchema.array().optional(),
    kuboRpcClientsOptions: TransformKuboRpcClientOptionsSchema.optional(),
    httpRoutersOptions: z.string().url().startsWith("http", "HTTP router URL must start with http:// or https://").array().optional(),
    pubsubKuboRpcClientsOptions: TransformKuboRpcClientOptionsSchema.optional(),
    pkcRpcClientsOptions: RpcUrlSchema.array().nonempty().optional(),
    dataPath: DirectoryPathSchema.optional(),
    resolveAuthorNames: z.boolean(),
    nameResolvers: NameResolverSchema.array().optional(),
    libp2pJsClientsOptions: z
        .object({
            key: z.string().min(1),
            libp2pOptions: z.custom<libp2pOptions>().default({}),
            // `http` is excluded at the type level (see heliaOptions) and rejected here at runtime too,
            // since z.custom() alone would let a JS caller pass it and have it silently ignored.
            heliaOptions: z
                .custom<Partial<heliaOptions>>()
                .refine((options) => !("http" in options), {
                    message: "heliaOptions.http is not supported: the libp2p-js client is composed without Helia's HTTP components"
                })
                .default({}),
            // Size cap for the libp2p-js block cache. Defaults per runtime (see
            // runtime/{node,browser}/blockstore.ts) and is ignored when heliaOptions.blockstore is
            // supplied, since the caller then owns block storage entirely.
            blockstoreOptions: z
                .object({
                    maxBytes: z.number().positive().optional(),
                    // evict down to this fraction of maxBytes when the cap is hit
                    lowWaterRatio: z.number().gt(0).lte(1).optional()
                })
                .optional()
        })
        .array()
        .max(1, "Only one libp2pJsClientOptions is allowed at the moment")
        .optional(),
    validatePages: z.boolean(), // if false, pkc-js will not validate pages in commentUpdate/Community/getPage
    userAgent: UserAgentSchema,
    // Options for tests only. Should not be used in production
    publishInterval: z.number().positive(), // in ms, the time to wait for community instances to publish updates. Default is 20s
    updateInterval: z.number().positive(), // in ms, the time to wait for comment/community instances to check for updates. Default is 1min
    noData: z.boolean(), // if true, dataPath is ignored, all database and cache data is saved in memory
    challenges: z.record(z.string(), z.custom<ChallengeFileFactoryInput>()).optional(), // challenges registered on the instance (pkc.settings.challenges), each takes the place of the built-in of its name
    pageSorts: z.record(z.string(), z.custom<PageSortFileFactoryInput>()).optional() // page sorts registered on the instance (pkc.settings.pageSorts), each takes the place of the built-in of its name (issue #73)
});

const defaultPubsubKuboRpcClientsOptions = [
    { url: "https://pubsubprovider.xyz/api/v0" },
    { url: "https://pubsub.routing.lol/api/v0" }
] as const;

const defaultIpfsGatewayUrls = ["https://ipfsgateway.xyz", "https://gateway.routing.lol", "https://gateway.routerofbitsocial.xyz"] as const;

// pkcOptions.logger (issue #493). `instance` is a root from @pkcprotocol/pkc-logger's createLogger(); `buffer` sizes the
// root pkc-js creates when no instance is given. Only one of them makes sense: a caller who hands over a root already
// sized its buffer. Neither crosses the RPC wire: the PKC constructor strips this key from parsedPKCOptions.
const LoggerInstanceSchema = z.custom<Logger>(
    (value) => typeof value === "function" && typeof (value as Partial<Logger>).child === "function",
    { message: "pkcOptions.logger.instance must be a root logger from @pkcprotocol/pkc-logger createLogger()" }
);

export const PKCLoggerOptionSchema = z
    .object({
        instance: LoggerInstanceSchema.optional(),
        buffer: z.object({ maxBytes: z.number().int().nonnegative() }).strict().optional()
    })
    .strict()
    .refine((value) => !(value.instance && value.buffer), {
        message: "pkcOptions.logger accepts either instance or buffer, not both: an instance already has its own buffer"
    });

export const PKCUserOptionsSchema = PKCUserOptionBaseSchema.extend({
    // used in await PKC({PKCOption}), will set defaults here
    logger: PKCLoggerOptionSchema.optional(),
    ipfsGatewayUrls: PKCUserOptionBaseSchema.shape.ipfsGatewayUrls
        .default([...defaultIpfsGatewayUrls])
        .transform((val) => (val === undefined ? [...defaultIpfsGatewayUrls] : val)),
    pubsubKuboRpcClientsOptions: PKCUserOptionBaseSchema.shape.pubsubKuboRpcClientsOptions.default([...defaultPubsubKuboRpcClientsOptions]),
    httpRoutersOptions: PKCUserOptionBaseSchema.shape.httpRoutersOptions.default([
        "https://peers.pleb.bot",
        "https://routing.lol",
        "https://routerofbitsocial.xyz",
        "https://bsotracker.online"
    ]),
    resolveAuthorNames: PKCUserOptionBaseSchema.shape.resolveAuthorNames.default(true),
    publishInterval: PKCUserOptionBaseSchema.shape.publishInterval.default(20000),
    updateInterval: PKCUserOptionBaseSchema.shape.updateInterval.default(60000),
    noData: PKCUserOptionBaseSchema.shape.noData.default(false),
    validatePages: PKCUserOptionBaseSchema.shape.validatePages.default(true),
    userAgent: PKCUserOptionBaseSchema.shape.userAgent.default(version.USER_AGENT)
}).transform((args) => {
    if (
        JSON.stringify(args.pubsubKuboRpcClientsOptions) === JSON.stringify(defaultPubsubKuboRpcClientsOptions) &&
        args.libp2pJsClientsOptions
    ) {
        return {
            ...args,
            pubsubKuboRpcClientsOptions: [] as z.infer<typeof PKCUserOptionBaseSchema.shape.pubsubKuboRpcClientsOptions>
        };
    } else return args;
});

export const PKCParsedOptionsSchema = PKCUserOptionBaseSchema.extend({
    // used to parse responses from rpc when calling getSettings
    kuboRpcClientsOptions: ParsedKuboRpcClientOptionsSchema.optional(),
    pubsubKuboRpcClientsOptions: ParsedKuboRpcClientOptionsSchema.optional(),
    nameResolvers: NameResolverSchema.array().optional()
}).strict();
