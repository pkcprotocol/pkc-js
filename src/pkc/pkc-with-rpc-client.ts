import { rpcUrlWithoutAuthKey } from "../clients/rpc-client/rpc-url.js";
import { PKC, throwIfOptionsUseRawSubplebbitIpfs, withoutSignerSecrets } from "./pkc.js";
import type { InputPKCOptions, GetCommunityArgs, GetCommentArgs } from "../types.js";
import { parseCreateRpcCommunityFunctionArgumentSchemaWithPKCErrorIfItFails } from "../schema/schema-util.js";
import { CreateRpcCommunityFunctionArgumentSchema } from "../community/schema.js";
import { RpcLocalCommunity } from "../community/rpc-local-community.js";
import { RpcRemoteCommunity } from "../community/rpc-remote-community.js";
import type { RpcLocalCommunityJson, RpcLocalCommunityUpdateResultType, RpcRemoteCommunityJson } from "../community/types.js";
import { z } from "zod";
import { PKCError } from "../pkc-error.js";
import { rejectWhenAbortSignalFires, rejectWhenCommunityStopsOrAborts, throwIfAbortSignalAborted } from "../util.js";
import type { AuthorNameRpcParam, CidRpcParam, PKCCommunitiesEntry } from "../clients/rpc-client/types.js";
import { parseRpcAuthorNameParam, parseRpcCidParam, parseRpcFetchCidParam } from "../clients/rpc-client/rpc-schema-util.js";
import { listStartedCommunities } from "./tracked-instance-registry-util.js";
import { findCommunitiesEntry } from "../community/communities-entry-util.js";
import { CommentJson } from "../publications/comment/types.js";
import type PKCRpcClient from "../clients/rpc-client/pkc-rpc-client.js";

// A communities list the RPC server sent in a shape this client can't parse (issue #455). It never becomes a
// communitieschange, so a wait for the list has to fail on this error instead
const isInvalidCommunitiesListError = (error: PKCError | Error): error is PKCError =>
    error instanceof PKCError && error.code === "ERR_INVALID_RPC_COMMUNITIES_SCHEMA";

// This is a helper class for separating RPC-client logic from main PKC
// Not meant to be used with end users
export class PKCWithRpcClient extends PKC {
    override _pkcRpcClient!: NonNullable<PKC["_pkcRpcClient"]>;
    override pkcRpcClientsOptions!: NonNullable<PKC["pkcRpcClientsOptions"]>;

    constructor(options: InputPKCOptions) {
        super(options);
        this._pkcRpcClient = this.clients.pkcRpcClients[Object.keys(this.clients.pkcRpcClients)[0]]; // will change later once we start supporting multiple RPCs
    }

    override async _init(): Promise<void> {
        await super._init();
        const log = this._log;

        this.communities = [];

        // Kept for the PKC's lifetime, not only until the first valid list: an older server with no communities sends
        // [], which parses, and only its next list (the one naming a new community) fails the schema
        this._pkcRpcClient.on("error", (error) => {
            if (isInvalidCommunitiesListError(error)) this._invalidCommunitiesListError = error;
        });
        this.on("communitieschange", () => {
            this._invalidCommunitiesListError = undefined;
            this._hasReceivedValidCommunitiesList = true;
        });
        this._waitForFirstValidCommunitiesList();

        this._pkcRpcClient.on("communitieschange", (newSubs) => this.emit("communitieschange", newSubs));

        for (const rpcUrl of Object.keys(this.clients.pkcRpcClients)) {
            const rpcClient = this.clients.pkcRpcClients[rpcUrl];
            rpcClient.on("error", (err) => this.emit("error", err));
            rpcClient.initalizeCommunitieschangeEvent().catch((err) => {
                log.error("_init: Failed to initialize RPC", rpcUrlWithoutAuthKey(rpcUrl), "communitieschange event", err);
            });
            rpcClient.initalizeSettingschangeEvent().catch((err) => {
                log.error("_init: Failed to initialize RPC", rpcUrlWithoutAuthKey(rpcUrl), "settingschange event", err);
            });
        }
        // TODO merge different pkcRpcClient.communities

        this._pkcRpcClient.on("settingschange", (newSettings) => {
            this.emit("settingschange", newSettings.pkcOptions);
        });
        // The registries of the server (issue #775): the same events a PKC that runs its own communities emits
        this._pkcRpcClient.on("challengeschange", (event) => this.emit("challengeschange", event));
        this._pkcRpcClient.on("pagesortschange", (event) => this.emit("pagesortschange", event));
    }

    // The schema error of the last communities list this client couldn't parse, until a valid list arrives
    private _invalidCommunitiesListError?: PKCError | Error;
    private _hasReceivedValidCommunitiesList = false;

    // A communities list the RPC server sends in a shape this client can't parse (e.g. a server on an older build)
    // never becomes a communitieschange, so every wait for the first list would hang. Fail them with the schema error
    // instead (issue #455), including waits that start after the list arrived (the server only re-sends on a change),
    // then wait again: a later valid list (e.g. after the server is upgraded and the client resubscribes) lets
    // createCommunity work again without recreating the PKC
    private _waitForFirstValidCommunitiesList() {
        this._promiseToWaitForFirstCommunitieschangeEvent = new Promise((resolve, reject) => {
            const cleanup = () => {
                this.removeListener("communitieschange", onCommunitiesChange);
                this._pkcRpcClient.removeListener("error", onRpcError);
            };
            const onCommunitiesChange = (event: { communities: PKCCommunitiesEntry[] }) => {
                cleanup();
                resolve(event);
            };
            const onRpcError = (error: PKCError | Error) => {
                if (!isInvalidCommunitiesListError(error)) return;
                cleanup();
                reject(error);
                this._waitForFirstValidCommunitiesList();
            };
            this.on("communitieschange", onCommunitiesChange);
            this._pkcRpcClient.on("error", onRpcError);
        });
        this._promiseToWaitForFirstCommunitieschangeEvent.catch(() => {}); // rejects only for a caller that awaits it
    }

    // The saved error only fails this wait while no valid list has arrived. After one, an invalid later list leaves
    // pkc.communities at the last valid list, as any delayed notification would, so lookups keep working on it
    protected override async _waitForCommunitiesToBeDefined() {
        if (this._invalidCommunitiesListError && !this._hasReceivedValidCommunitiesList) throw this._invalidCommunitiesListError;
        await super._waitForCommunitiesToBeDefined();
    }

    override async fetchCid(cid: CidRpcParam) {
        const parsedCid = parseRpcFetchCidParam(cid).cid;
        return this._pkcRpcClient.fetchCid({ cid: parsedCid });
    }

    override async resolveAuthorName(args: AuthorNameRpcParam) {
        const parsedArgs = parseRpcAuthorNameParam(args);
        return this._pkcRpcClient.resolveAuthorName(parsedArgs);
    }

    // Like the base wait, plus it fails with the schema error when a list arrives that this client can't parse, which
    // would otherwise leave RPC createCommunity waiting forever for the new community to be listed. That includes a list
    // that arrived before this wait started (e.g. ahead of the createCommunity response), since the server only re-sends
    // the list on a change
    override async _awaitCommunitiesToIncludeCommunity(communityAddress: string): Promise<void> {
        const isListed = () => Boolean(findCommunitiesEntry(this.communities, { address: communityAddress }));
        if (isListed()) return;
        if (this._invalidCommunitiesListError) throw this._invalidCommunitiesListError;
        await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                this.removeListener("communitieschange", onCommunitiesChange);
                this._pkcRpcClient.removeListener("error", onRpcError);
            };
            const onCommunitiesChange = () => {
                if (!isListed()) return;
                cleanup();
                resolve();
            };
            const onRpcError = (error: PKCError | Error) => {
                if (!isInvalidCommunitiesListError(error)) return;
                cleanup();
                reject(error);
            };
            this.on("communitieschange", onCommunitiesChange);
            this._pkcRpcClient.on("error", onRpcError);
        });
    }

    override async destroy() {
        for (const startedCommunity of listStartedCommunities(this)) {
            await startedCommunity.stopWithoutRpcCall();
        }
        await super.destroy();
        await this._pkcRpcClient.destroy();
    }

    // The RPC call below has no cancellation of its own, so an aborting caller (and pkc.destroy(),
    // which cannot reach into this function) would be left waiting on it. Racing the combined signal
    // gives them a way out, matching the direct path in PKC.getComment (issue #278).
    override async getComment(getCommentArgs: GetCommentArgs) {
        const { abortSignal, ...cidArgs } = getCommentArgs;
        const parsedArgs = parseRpcCidParam(cidArgs);
        const combined = this._combineWithDestroyAbortSignal(abortSignal);
        const cancellation = rejectWhenAbortSignalFires({
            abortSignal: combined.signal,
            error: () => new PKCError("ERR_GET_COMMENT_ABORTED", { getCommentArgs: parsedArgs, abortReason: abortSignal?.reason })
        });
        let commentIpfs: Awaited<ReturnType<PKCRpcClient["getComment"]>>;
        try {
            commentIpfs = await Promise.race([this._pkcRpcClient.getComment(parsedArgs), cancellation.promise]);
        } finally {
            cancellation.cleanup();
            combined.dispose();
        }
        return this.createComment({ ...parsedArgs, raw: { ...(parsedArgs as CommentJson)?.raw, comment: commentIpfs } });
    }

    override async getCommunity(getCommunityArgs: GetCommunityArgs) {
        if (!getCommunityArgs.address && !getCommunityArgs.name && !getCommunityArgs.publicKey) {
            throw new Error("At least one of address, name, or publicKey must be provided");
        }
        return super.getCommunity(getCommunityArgs);
    }

    override async createCommunity(
        options: z.infer<typeof CreateRpcCommunityFunctionArgumentSchema> | RpcRemoteCommunityJson | RpcLocalCommunityJson = {},
        opts?: { abortSignal?: AbortSignal }
    ): Promise<RpcLocalCommunity | RpcRemoteCommunity> {
        const log = this._log;
        throwIfAbortSignalAborted(opts?.abortSignal);
        throwIfOptionsUseRawSubplebbitIpfs(options);

        // No need to parse if it's a jsonified instance
        const parsedRpcOptions =
            "clients" in options ? options : parseCreateRpcCommunityFunctionArgumentSchemaWithPKCErrorIfItFails(options);

        log.trace("createCommunity: Received community options to create a community instance over RPC:", withoutSignerSecrets(options));

        const hasIdentifier =
            ("address" in parsedRpcOptions && typeof parsedRpcOptions.address === "string") ||
            ("name" in parsedRpcOptions && typeof parsedRpcOptions.name === "string") ||
            ("publicKey" in parsedRpcOptions && typeof parsedRpcOptions.publicKey === "string");
        const effectiveAddress =
            ((parsedRpcOptions as Record<string, unknown>).address as string | undefined) ||
            ((parsedRpcOptions as Record<string, unknown>).name as string | undefined) ||
            ((parsedRpcOptions as Record<string, unknown>).publicKey as string | undefined);

        if (hasIdentifier && effectiveAddress) {
            await this._waitForCommunitiesToBeDefined();
            // Found by address, name or identity key, so a community the RPC lists under its name is local when asked for by key
            const rpcLocalEntry = findCommunitiesEntry(this.communities, {
                address: (parsedRpcOptions as Record<string, unknown>).address as string | undefined,
                name: (parsedRpcOptions as Record<string, unknown>).name as string | undefined,
                publicKey: (parsedRpcOptions as Record<string, unknown>).publicKey as string | undefined
            });
            const isCommunityRpcLocal = Boolean(rpcLocalEntry);

            if ("clients" in options && isCommunityRpcLocal) {
                // Jsonified local community — rehydrate from raw.localCommunity instead of doing a fresh RPC fetch
                const community = new RpcLocalCommunity(this);
                const jsonified = parsedRpcOptions as unknown as RpcLocalCommunityJson;
                const rawRecord = (jsonified.raw as RpcLocalCommunity["raw"] | undefined)?.localCommunity as
                    | RpcLocalCommunityUpdateResultType
                    | undefined;
                if (rawRecord) {
                    if ("community" in rawRecord) community.initRpcInternalCommunityAfterFirstUpdateNoMerge(rawRecord);
                    else community.initRpcInternalCommunityBeforeFirstUpdateNoMerge(rawRecord);
                }
                if (jsonified.raw) Object.assign(community.raw, jsonified.raw);
                await community._loadExportsSnapshot();
                return community;
            } else if (isCommunityRpcLocal) {
                // No jsonified data — do a fresh fetch
                const community = new RpcLocalCommunity(this);
                community.setAddress(rpcLocalEntry!.address);
                // wait for one update here, and then stop
                const updatePromise = new Promise((resolve) => community.once("update", resolve));
                let error: PKCError | Error | undefined;
                const errorPromise = new Promise((resolve) => community.once("error", (err) => resolve((error = err))));
                // Every wait below is unbounded: the subscribe call may never be answered, and the
                // server may never push an update for a community it hosts. Without something to
                // lose to, an aborting caller (and pkc.destroy(), which cannot reach into this
                // function) is left with a promise that never settles — issue #277. The instance is
                // tracked in _updatingCommunities before the first wait, so a third-party stop()
                // reaches it too, and that is the second way out.
                const combined = this._combineWithDestroyAbortSignal(opts?.abortSignal);
                const cancellation = rejectWhenCommunityStopsOrAborts({
                    community,
                    abortSignal: combined.signal
                });
                try {
                    await Promise.race([community._createAndSubscribeToNewUpdatingCommunity(community), cancellation.promise]);
                    await Promise.race([community.update(), cancellation.promise]);
                    await Promise.race([updatePromise, errorPromise, cancellation.promise]);
                } catch (e) {
                    // stop() is a no-op on an instance that is already stopped, which is exactly the
                    // case when we lost to a stop rather than to an abort.
                    await community
                        .stop()
                        .catch((stopErr) => log.error("createCommunity: Failed to stop a cancelled community instance", stopErr));
                    throw e;
                } finally {
                    cancellation.cleanup();
                    combined.dispose();
                }
                await community.stop();
                if (error) throw error;
                await community._loadExportsSnapshot();
                return community;
            } else {
                log.trace("createCommunity: Creating a remote RPC community instance with address", effectiveAddress);
                const remoteCommunity = new RpcRemoteCommunity(this);
                await this._setCommunityIpfsOnInstanceIfPossible(remoteCommunity, parsedRpcOptions);

                return remoteCommunity;
            }
        } else if (!hasIdentifier) {
            // Check if this looks like a CommunityIpfs record — handle as remote community init
            if ("signature" in parsedRpcOptions) {
                const remoteCommunity = new RpcRemoteCommunity(this);
                await this._setCommunityIpfsOnInstanceIfPossible(remoteCommunity, parsedRpcOptions);
                return remoteCommunity;
            }
            // We're creating a new local community
            const communityPropsAfterCreation = await this._pkcRpcClient!.createCommunity(parsedRpcOptions);
            log(
                `createCommunity: Created new local-RPC community (${communityPropsAfterCreation.localCommunity.address}) with props:`,
                JSON.parse(JSON.stringify(communityPropsAfterCreation))
            );
            const community = new RpcLocalCommunity(this);
            await community.initRpcInternalCommunityBeforeFirstUpdateNoMerge(communityPropsAfterCreation);
            community.emit("update", community);
            await this._awaitCommunitiesToIncludeCommunity(communityPropsAfterCreation.localCommunity.address);
            await community._loadExportsSnapshot();
            return community;
        } else throw Error("Failed to create community rpc instance, are you sure you provided the correct args?");
    }
}
