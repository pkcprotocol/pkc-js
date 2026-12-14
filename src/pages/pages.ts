import { parseModQueuePageIpfs, parsePageIpfs } from "./util.js";
import { parseJsonWithPKCErrorIfFails, parseModQueuePageIpfsSchemaWithPKCErrorIfItFails } from "../schema/schema-util.js";
import { EncryptedEncodedSchema } from "../pubsub-messages/schema.js";
import { AES_256_GCM_KEY_LENGTH, decodeEncrypted, decryptStringAes256Gcm } from "../signer/encryption.js";
import { fromString as uint8ArrayFromString } from "uint8arrays/from-string";
import type { Logger } from "@pkcprotocol/pkc-logger";
import type { GetPageParam, ModQueuePageIpfs, ModQueuePageTypeJson, PageIpfs, PageTypeJson, PostSortName, ReplySortName } from "./types.js";
import { verifyModQueuePage, verifyPage } from "../signer/signatures.js";
import {
    BasePagesClientsManager,
    CommunityPostsPagesClientsManager,
    RepliesPagesClientsManager,
    CommunityModQueueClientsManager
} from "./pages-client-manager.js";
import { PKCError } from "../pkc-error.js";
import { deepMergeRuntimeFields, hideClassPrivateProps, throwIfAbortSignalAborted } from "../util.js";
import { Comment } from "../publications/comment/comment.js";
import { RemoteCommunity } from "../community/remote-community.js";
import { PKC } from "../pkc/pkc.js";
import { parsePageCidParams } from "./schema-util.js";
import { getAuthorNameFromRuntime } from "../publications/publication-author.js";
import { sha256 } from "js-sha256";
import { applyNameResolvedCacheToCrosspost } from "../publications/comment/crosspost-runtime.js";
import type { PageRuntimeFields } from "./util.js";

type BaseProps = {
    community: Pick<RemoteCommunity, "publicKey" | "name" | "signature"> & {
        _getStopAbortSignal?: () => AbortSignal | undefined;
        // IPNS-over-pubsub record topic of the community these pages belong to, used to scope
        // bitswap session seed peers when fetching page CIDs through helia (issue #202).
        // PostsPages/ModQueuePages read it off the RemoteCommunity instance itself; RepliesPages
        // get it propagated by Comment.setCommunityAddress.
        ipnsPubsubTopic?: RemoteCommunity["ipnsPubsubTopic"];
    };
    pkc: PKC;
    // The owner's child logger for these pages (issue #493): a community's "posts"/"mod-queue" child or a comment's
    // "replies" child, so page lines carry the owner's tags.
    log: Logger;
};

type PostsProps = Pick<PostsPages, "pages" | "pageCids"> & BaseProps & { community: RemoteCommunity };
type RepliesProps = Pick<RepliesPages, "pages" | "pageCids"> &
    BaseProps & {
        parentComment: Comment;
    };

type ModQueueProps = Pick<ModQueuePages, "pageCids" | "pages"> & BaseProps & { community: RemoteCommunity };

// A private mod queue has no RemoteCommunity behind it: it is the answer to a communityQuery, which knows the community
// only by the key and name it was signed for. `key` is the base64 AES-256-GCM key of the answer, absent for an empty queue
type PrivateModQueueProps = Pick<ModQueuePages, "pageCids" | "pages"> & BaseProps & { key?: string };

export class BasePages {
    pages!: PostsPages["pages"] | RepliesPages["pages"] | ModQueuePages["pages"];
    pageCids!: PostsPages["pageCids"] | RepliesPages["pageCids"] | ModQueuePages["pageCids"];
    clients!: BasePagesClientsManager["clients"];
    _clientsManager!: BasePagesClientsManager;
    _parentComment: Comment | undefined = undefined; // would be undefined if the comment is not initialized yet and we don't have comment.cid
    _community!: BaseProps["community"];

    constructor(props: PostsProps | RepliesProps | ModQueueProps | PrivateModQueueProps) {
        this._initClientsManager(props.pkc, props.log);
        this.updateProps(props);
        hideClassPrivateProps(this);
    }

    updateProps(props: Omit<PostsProps | RepliesProps | ModQueueProps | PrivateModQueueProps, "pkc" | "log">) {
        this.pages = props.pages;
        this.pageCids = props.pageCids;
        this._community = props.community;
        if (this.pageCids) {
            this._clientsManager.updatePageCidsToSortTypes(this.pageCids);
            this._clientsManager.updatePagesMaxSizeCache(Object.values(this.pageCids), 1024 * 1024);
        }
        if (this.pages) {
            for (const preloadedPage of Object.values(this.pages)) {
                if (preloadedPage?.nextCid) this._clientsManager.updatePagesMaxSizeCache([preloadedPage.nextCid], 1024 * 1024);
                if (preloadedPage) this._applyNameResolvedCacheToPage(preloadedPage);
            }
        }
    }

    _applyNameResolvedCacheToPage(page: PageTypeJson | ModQueuePageTypeJson) {
        const cache = this._clientsManager._pkc._memCaches.nameResolvedCache;
        for (const comment of page.comments) {
            // The embedded authors of a crossposting comment in this page. Only a cached verdict is
            // applied, which is free; no resolution is triggered on their behalf, since a page holds
            // many comments and each could carry a whole chain of distinct domains. A Comment
            // instance does trigger resolution for every level of its own crosspost chain, see
            // Comment._resolveAuthorNamesInBackground.
            if (comment.crosspost) applyNameResolvedCacheToCrosspost({ crosspost: comment.crosspost, cache });

            const domain = getAuthorNameFromRuntime(comment.author);
            if (!domain) continue;
            const cacheKey = sha256(domain + comment.signature.publicKey);
            const cached = cache.get(cacheKey);
            if (typeof cached === "boolean") comment.author.nameResolved = cached;
        }
    }

    protected _initClientsManager(pkc: PKC, log: Logger) {
        throw Error(`This function should be overridden`);
    }

    resetPages() {
        // Called when the community changes address and needs to remove all the comments with the old community address
        this.pageCids = {};
        this.pages = {};
    }

    async _validatePage(pageIpfs: PageIpfs | ModQueuePageIpfs, pageCid?: string) {
        throw Error("should be implemented");
    }

    async _fetchAndVerifyPage(opts: {
        pageCid: string;
        pageMaxSize?: number;
        abortSignal?: AbortSignal;
    }): Promise<{ page: PageIpfs | ModQueuePageIpfs; runtimeFields?: PageRuntimeFields }> {
        const { page: pageIpfs, runtimeFields } = await this._clientsManager.fetchPage({
            pageCid: opts.pageCid,
            pageMaxSize: opts.pageMaxSize,
            abortSignal: opts.abortSignal
        });
        if (!this._clientsManager._pkc._pkcRpcClient && this._clientsManager._pkc.validatePages) {
            throwIfAbortSignalAborted(opts.abortSignal);
            await this._validatePage(pageIpfs, opts.pageCid);
        }

        return { page: pageIpfs, runtimeFields };
    }

    _parseRawPageIpfs(pageIpfs: PageIpfs | ModQueuePageIpfs): ModQueuePageTypeJson | PageTypeJson {
        throw Error("should be implemented");
    }

    async getPage(args: GetPageParam): Promise<PageTypeJson | ModQueuePageTypeJson> {
        if (!this._community?.publicKey && !this._community?.name)
            throw Error("Community publicKey or name needs to be defined under page");
        const { abortSignal, ...serializable } = args;
        throwIfAbortSignalAborted(abortSignal);
        const parsedArgs = parsePageCidParams(serializable);

        const { page: pageIpfs, runtimeFields } = await this._fetchAndVerifyPage({ pageCid: parsedArgs.cid, abortSignal });
        const parsed = this._parseRawPageIpfs(pageIpfs);
        this._applyNameResolvedCacheToPage(parsed);
        if (runtimeFields) deepMergeRuntimeFields(parsed, runtimeFields);
        return parsed;
    }

    // method below will be present in both community.posts and comment.replies
    async validatePage(page: PageIpfs | PageTypeJson) {
        if (this._clientsManager._pkc.validatePages)
            throw Error("This function is used for manual verification and you need to have pkc.validatePages=false");
        const pageIpfs = <PageIpfs>{ comments: page.comments.map((comment) => ("comment" in comment ? comment : comment.raw)) };

        await this._validatePage(pageIpfs);
    }

    _stop() {}
}

export class RepliesPages extends BasePages {
    override pages!: Partial<Record<ReplySortName, PageTypeJson>>;

    override pageCids!: Record<ReplySortName, string>;

    override clients!: RepliesPagesClientsManager["clients"];

    override _clientsManager!: RepliesPagesClientsManager;
    override _parentComment: Comment; // is always defined but we need to check its field if they're initialized or not

    constructor(props: RepliesProps) {
        super(props);
        this._parentComment = props.parentComment;
        hideClassPrivateProps(this);
    }

    override updateProps(props: Omit<RepliesProps, "pkc" | "log" | "parentComment">) {
        super.updateProps(props);
    }

    protected override _initClientsManager(pkc: PKC, log: Logger): void {
        this._clientsManager = new RepliesPagesClientsManager({ pkc, pages: this, log });
        this.clients = this._clientsManager.clients;
    }

    override async _fetchAndVerifyPage(opts: {
        pageCid: string;
        pageMaxSize?: number;
        abortSignal?: AbortSignal;
    }): Promise<{ page: PageIpfs; runtimeFields?: PageRuntimeFields }> {
        const result = await super._fetchAndVerifyPage(opts);
        return { page: result.page as PageIpfs, runtimeFields: result.runtimeFields };
    }

    override _parseRawPageIpfs(pageIpfs: PageIpfs): PageTypeJson {
        return parsePageIpfs(pageIpfs, this._clientsManager._log);
    }

    override async getPage(args: GetPageParam): Promise<PageTypeJson> {
        if (!this._parentComment?.cid)
            throw new PKCError("ERR_USER_ATTEMPTS_TO_GET_REPLIES_PAGE_WITHOUT_PARENT_COMMENT_CID", {
                getPageArgs: args,
                parentComment: this._parentComment
            });

        if (typeof this._parentComment?.depth !== "number")
            throw new PKCError("ERR_USER_ATTEMPTS_TO_GET_REPLIES_PAGE_WITHOUT_PARENT_COMMENT_DEPTH", {
                parentComment: this._parentComment,
                getPageArgs: args
            });

        if (!this._parentComment?.postCid)
            throw new PKCError("ERR_USER_ATTEMPTS_TO_GET_REPLIES_PAGE_WITHOUT_PARENT_COMMENT_POST_CID", {
                getPageArgs: args,
                parentComment: this._parentComment
            });

        // we need to make all updating comment instances do the getPage call to cache _loadedUniqueCommentFromGetPage in a centralized instance

        return <PageTypeJson>await super.getPage(args);
    }

    override async _validatePage(pageIpfs: PageIpfs, pageCid?: string) {
        if (!this._parentComment?.cid)
            throw new PKCError("ERR_USER_ATTEMPTS_TO_VALIDATE_REPLIES_PAGE_WITHOUT_PARENT_COMMENT_CID", {
                pageIpfs,
                pageCid,
                parentComment: this._parentComment
            });

        if (typeof this._parentComment?.depth !== "number")
            throw new PKCError("ERR_USER_ATTEMPTS_TO_VALIDATE_REPLIES_PAGE_WITHOUT_PARENT_COMMENT_DEPTH", {
                pageIpfs,
                parentComment: this._parentComment,
                pageCid
            });

        if (!this._parentComment?.postCid)
            throw new PKCError("ERR_USER_ATTEMPTS_TO_VALIDATE_REPLIES_PAGE_WITHOUT_PARENT_COMMENT_POST_CID", {
                pageIpfs,
                pageCid,
                parentComment: this._parentComment
            });

        if (pageIpfs.comments.length === 0) return;
        const baseDepth = pageIpfs.comments[0].comment?.depth;
        const isUniformDepth = pageIpfs.comments.every((comment) => comment.comment.depth === baseDepth);
        const pageSortName = Object.entries(this.pageCids).find(([_, pageCid]) => pageCid === pageCid)?.[0];
        const verificationOpts = {
            pageCid,
            pageSortName,
            page: pageIpfs,
            resolveAuthorNames: this._clientsManager._pkc.resolveAuthorNames,
            clientsManager: this._clientsManager,
            community: this._community,
            parentComment: isUniformDepth ? this._parentComment : { postCid: this._parentComment.postCid }, // if it's a flat page, we don't need to verify the parent comment. Only the post

            validatePages: this._clientsManager._pkc.validatePages,
            validateUpdateSignature: false, // no need because we verified that page cid matches its content
            abortSignal: this._parentComment._getStopAbortSignal(),
            log: this._clientsManager._log
        };
        const signatureValidity = await verifyPage(verificationOpts);
        if (!signatureValidity.valid)
            throw new PKCError("ERR_REPLIES_PAGE_IS_INVALID", {
                signatureValidity,
                verificationOpts
            });
    }
}

export class PostsPages extends BasePages {
    override pages!: Partial<Record<PostSortName, PageTypeJson>>;

    override pageCids!: Record<PostSortName, string>;

    override clients!: CommunityPostsPagesClientsManager["clients"];

    override _clientsManager!: CommunityPostsPagesClientsManager;
    override _parentComment: undefined = undefined; // would be undefined because we don't have a parent comment for posts
    override _community!: RemoteCommunity;

    constructor(props: PostsProps) {
        super(props);
    }

    override updateProps(props: Omit<PostsProps, "pkc" | "log">) {
        super.updateProps(props);
    }

    protected override _initClientsManager(pkc: PKC, log: Logger): void {
        this._clientsManager = new CommunityPostsPagesClientsManager({ pkc, pages: this, log });
        this.clients = this._clientsManager.clients;
    }

    override async _fetchAndVerifyPage(opts: {
        pageCid: string;
        pageMaxSize?: number;
        abortSignal?: AbortSignal;
    }): Promise<{ page: PageIpfs; runtimeFields?: PageRuntimeFields }> {
        const result = await super._fetchAndVerifyPage(opts);
        return { page: result.page as PageIpfs, runtimeFields: result.runtimeFields };
    }

    override _parseRawPageIpfs(pageIpfs: PageIpfs): PageTypeJson {
        return parsePageIpfs(pageIpfs, this._clientsManager._log);
    }

    override async getPage(getPageArgs: GetPageParam): Promise<PageTypeJson> {
        // we need to make all updating community instances do the getPage call to cache _loadedUniqueCommentFromGetPage

        return <PageTypeJson>await super.getPage(getPageArgs);
    }

    override async _validatePage(pageIpfs: PageIpfs, pageCid?: string) {
        if (pageIpfs.comments.length === 0) return;
        const pageSortName = Object.entries(this.pageCids).find(([_, pageCid]) => pageCid === pageCid)?.[0];
        const verificationOpts = {
            pageCid,
            pageSortName,
            page: pageIpfs,
            resolveAuthorNames: this._clientsManager._pkc.resolveAuthorNames,
            clientsManager: this._clientsManager,
            community: this._community,
            parentComment: { cid: undefined, postCid: undefined, depth: -1 },

            validatePages: this._clientsManager._pkc.validatePages,
            validateUpdateSignature: false, // no need because we verified that page cid matches its content
            abortSignal: this._community._getStopAbortSignal?.(),
            log: this._clientsManager._log
        };
        const signatureValidity = await verifyPage(verificationOpts);
        if (!signatureValidity.valid)
            throw new PKCError("ERR_POSTS_PAGE_IS_INVALID", {
                signatureValidity,
                verificationOpts
            });
    }
}

type ModQueuePageCids = Record<string, string>; // cid string, we assume pendingApproval is under pageCids

export class ModQueuePages extends BasePages {
    override pages!: Partial<Record<string, ModQueuePageTypeJson>>;
    override pageCids!: ModQueuePageCids;
    override _parentComment = undefined;

    constructor(props: ModQueueProps | PrivateModQueueProps) {
        super(props);
    }

    override resetPages(): void {
        this.pageCids = {};
        this.pages = {};
    }

    protected override _initClientsManager(pkc: PKC, log: Logger): void {
        this._clientsManager = new CommunityModQueueClientsManager({ pkc, pages: this, log });
        this.clients = this._clientsManager.clients;
    }

    override async _fetchAndVerifyPage(opts: {
        pageCid: string;
        pageMaxSize?: number;
        abortSignal?: AbortSignal;
    }): Promise<{ page: ModQueuePageIpfs; runtimeFields?: PageRuntimeFields }> {
        const result = await super._fetchAndVerifyPage(opts);
        return { page: result.page as ModQueuePageIpfs, runtimeFields: result.runtimeFields };
    }

    override _parseRawPageIpfs(pageIpfs: ModQueuePageIpfs): ModQueuePageTypeJson {
        return parseModQueuePageIpfs(pageIpfs, this._clientsManager._log);
    }

    override async getPage(getPageArgs: GetPageParam): Promise<ModQueuePageTypeJson> {
        return <ModQueuePageTypeJson>await super.getPage(getPageArgs);
    }

    override async _validatePage(pageIpfs: ModQueuePageIpfs, pageCid?: string) {
        if (pageIpfs.comments.length === 0) return;
        const pageSortName = Object.entries(this.pageCids).find(([_, pageCid]) => pageCid === pageCid)?.[0];
        const verificationOpts = {
            pageCid,
            pageSortName,
            page: pageIpfs,
            resolveAuthorNames: this._clientsManager._pkc.resolveAuthorNames,
            clientsManager: this._clientsManager,
            community: this._community,
            parentComment: { cid: undefined, postCid: undefined, depth: -1 },

            validatePages: this._clientsManager._pkc.validatePages,
            validateUpdateSignature: false, // no need because we verified that page cid matches its content
            abortSignal: this._community._getStopAbortSignal?.(),
            log: this._clientsManager._log
        };
        const signatureValidity = await verifyModQueuePage(verificationOpts);
        if (!signatureValidity.valid)
            throw new PKCError("ERR_MOD_QUEUE_PAGE_IS_INVALID", {
                signatureValidity,
                verificationOpts
            });
    }
}

// The mod queue of a community that keeps it private (issue #717), as answered to a communityQuery. Same pages as a
// public mod queue, but each one is stored on IPFS inside an `encrypted` envelope of type aes-256-gcm, and the key came
// with the answer. The page is fetched by its cid as an opaque file and decrypted and verified here, also when this
// client is connected to an RPC server: the server never learns the key, so it could not hand over a readable page
export class PrivateModQueuePages extends ModQueuePages {
    _key?: Uint8Array = undefined; // initialised so hideClassPrivateProps hides it

    constructor(props: PrivateModQueueProps) {
        super(props);
        if (props.key) {
            const key = uint8ArrayFromString(props.key, "base64");
            if (key.length !== AES_256_GCM_KEY_LENGTH)
                throw new PKCError("ERR_PRIVATE_MOD_QUEUE_KEY_IS_INVALID", { keyLength: key.length, expected: AES_256_GCM_KEY_LENGTH });
            this._key = key;
        }
        hideClassPrivateProps(this);
    }

    override async _fetchAndVerifyPage(opts: {
        pageCid: string;
        pageMaxSize?: number;
        abortSignal?: AbortSignal;
    }): Promise<{ page: ModQueuePageIpfs; runtimeFields?: PageRuntimeFields }> {
        const pkc = this._clientsManager._pkc;
        if (!this._key) throw new PKCError("ERR_PRIVATE_MOD_QUEUE_HAS_NO_KEY", { pageCid: opts.pageCid });
        throwIfAbortSignalAborted(opts.abortSignal);
        const { content } = await pkc.fetchCid({ cid: opts.pageCid });
        throwIfAbortSignalAborted(opts.abortSignal);

        let decrypted: string;
        try {
            const envelope = EncryptedEncodedSchema.parse(parseJsonWithPKCErrorIfFails(content));
            decrypted = await decryptStringAes256Gcm(decodeEncrypted(envelope), this._key);
        } catch (e) {
            throw new PKCError("ERR_FAILED_TO_DECRYPT_PRIVATE_MOD_QUEUE_PAGE", { pageCid: opts.pageCid, cause: e });
        }
        const page = <ModQueuePageIpfs>parseModQueuePageIpfsSchemaWithPKCErrorIfItFails(parseJsonWithPKCErrorIfFails(decrypted));
        // Verified here whether or not an RPC server is connected, unlike a public page: the server never saw this one
        if (pkc.validatePages) await this._validatePage(page, opts.pageCid);
        if (page.nextCid) this._clientsManager.updatePagesMaxSizeCache([page.nextCid], 1024 * 1024);
        return { page };
    }
}
