import { z } from "zod";

import { NameResolverSerializedSchema, PKCParsedOptionsSchema, PKCUserOptionBaseSchema } from "../../schema.js";
import type { Server as HTTPServer } from "http";
import type { Server as HTTPSServer } from "https";
import { ChallengeFileSchema, PageSortFileSchema } from "../../community/schema.js";
import type { InputPKCOptions } from "../../types.js";

// Setting up WS

const WsServerClassOptions = z.object({
    // 0 asks the OS for an ephemeral port (no reserve-then-rebind race); read the bound port from
    // the server's http server after the "listening" event
    port: z.number().int().nonnegative().optional(),
    // Address `port` is bound on, not used with `server`. Default "localhost": 127.0.0.1 and ::1, like Kubo's
    // Addresses.API, which is loopback too. min(1) because Node reads an empty host as every interface.
    listenAddress: z.string().min(1).optional(),
    server: z.custom<HTTPServer | HTTPSServer>().optional()
});

export const CreatePKCWsServerOptionsSchema = z
    .object({
        pkcOptions: z.custom<InputPKCOptions>().optional(), // no need to validate here, will be validated with await PKC()
        authKey: z.string().optional(),
        // Ask every connection for the auth key, also the ones from this machine. Off by default, like Kubo's
        // API.Authorizations (issue #684)
        requireAuthKey: z.boolean().optional(),
        startStartedCommunitiesOnStartup: z.boolean().optional(),
        // Controls how many communities are auto-started in parallel on boot.
        // 0 or 1 disables parallelism (sequential start). Default: 5
        autoStartConcurrency: z.number().int().nonnegative().optional(),
        // community.export() policy: when false, the server rejects exportCommunity calls with
        // includePrivateKey: true. Default true (private-RPC scope). Public-RPC operators set false.
        allowPrivateKeyExport: z.boolean().optional(),
        // Orphan export-file sweep: on server startup, export sqlite files in <pkcDataPath>/exports/
        // older than this many milliseconds are deleted. Default 86_400_000 (24h). Lower it to
        // reclaim disk sooner; raise it to retain never-downloaded exports for longer.
        // Set it to 0 to disable the sweep entirely — export files are then kept forever and pkc-js
        // never auto-removes them.
        exportFileMaxAgeMs: z.number().int().nonnegative().optional()
    })
    .merge(WsServerClassOptions)
    .loose()
    .refine((options) => !options.requireAuthKey || Boolean(options.authKey), {
        message: "requireAuthKey needs a non-empty authKey",
        path: ["authKey"]
    })
    .refine((options) => !options.requireAuthKey || !options.authKey || isUsableInRpcUrl(options.authKey), {
        message: "requireAuthKey needs an authKey that a URL path does not change: letters, digits, - and _ are safe",
        path: ["authKey"]
    });

// The auth key is the path of the RPC URL, and a URL changes some characters of it: "a b" is sent as "/a%20b". A "?" ends
// the path, and rpc-websockets finds the methods of a connection by its path alone
const isUsableInRpcUrl = (authKey: string): boolean => new URL(`ws://localhost/${authKey}`).pathname === `/${authKey}`;

// rpc WS

export const SetNewSettingsPKCWsServerSchema = z.object({
    pkcOptions: PKCUserOptionBaseSchema.extend({
        nameResolvers: NameResolverSerializedSchema.array().optional()
    }).loose()
});

// Where an entry of `challenges` / `pageSorts` comes from (issue #775): shipped with the server's pkc-js, or registered
// on the server. Optional: an older server does not send it.
const RegistrySourceSchema = z.enum(["built-in", "registered"]);

export const PKCWsServerSettingsSerializedSchema = z.object({
    pkcOptions: PKCParsedOptionsSchema.loose(),
    challenges: z.record(
        z.string(),
        // getChallenge is omitted to avoid throwing because of a recursive dependency; validateChallengeSettings
        // is omitted because it is a function that cannot cross the wire and only ever runs community-side.
        ChallengeFileSchema.omit({ getChallenge: true, validateChallengeSettings: true }).extend({
            source: RegistrySourceSchema.optional()
        })
    ),
    // The page sorts the server can resolve settings.pages[].name against (issue #73), minus their functions, so
    // a client can render a picker and reject an unknown name before the round trip. Optional: an older server
    // does not send it.
    pageSorts: z
        .record(
            z.string(),
            PageSortFileSchema.omit({ score: true, validatePageSortSettings: true }).extend({ source: RegistrySourceSchema.optional() })
        )
        .optional()
});
