import { randomBytes } from "crypto";
import { sha256 } from "js-sha256";
import { stringify as deterministicStringify } from "safe-stable-stringify";
import { toString as uint8ArrayToString } from "uint8arrays/to-string";
import type { Logger } from "@pkcprotocol/pkc-logger";
import { calculateIpfsCidV0, hideClassPrivateProps, retryKuboIpfsAddAndProvide } from "../../../../util.js";
import { encodeEncrypted, encryptStringAes256Gcm, generateAes256GcmKey } from "../../../../signer/encryption.js";
import type { ModQueueCommentInPage, ModQueuePageIpfs } from "../../../../pages/types.js";
import type { ModQueueQueryResult } from "../../../../publications/community-query/types.js";
import type { CommunityIpfsType } from "../../../../community/types.js";
import type { LocalCommunity } from "../local-community.js";
import { UNPIN_GRACE_PERIOD_MS } from "./cleanup.js";
import { modQueueQueryRoles, modQueueVisibility } from "./publication-validation.js";
import { PKCError } from "../../../../pkc-error.js";
import type { CommunitySettings } from "../../../../community/types.js";

// What creation and every edit that carries settings store: the same settings with settings.modQueue.visibility
// written out. Settings are replaced as a whole by an edit, and one that leaves the mod queue out keeps it private.
// A private mod queue is read through a communityQuery, which is a challenge exchange: asking for both is refused, so
// a community never ends up with a mod queue nobody can reach.
// Only a community being created gets a public mod queue for having no challenge exchange: it holds nothing yet. An
// edit that turns the exchange off has to say "public" itself, or it would publish what the community holds back
export function settingsWithExplicitModQueueVisibility<T extends CommunitySettings>({
    settings,
    communityIsBeingCreated
}: {
    settings: T;
    communityIsBeingCreated: boolean;
}): T {
    const visibility = settings.modQueue?.visibility ?? (communityIsBeingCreated ? modQueueVisibility(settings) : "private");
    if (visibility === "private" && settings.disablePubsubChallengeExchange)
        throw new PKCError("ERR_PRIVATE_MOD_QUEUE_NEEDS_CHALLENGE_EXCHANGE", {
            modQueue: { ...settings.modQueue, visibility },
            disablePubsubChallengeExchange: settings.disablePubsubChallengeExchange
        });
    return { ...settings, modQueue: { ...settings.modQueue, visibility } };
}

// A page of a private mod queue is read with pkc.fetchCid(), which refuses a file over 1 MiB, and the page is stored as
// base64 inside its envelope, which makes it a third larger. So every page holds at most this much of the queue, where a
// public mod queue lets its later pages grow
export const PRIVATE_MOD_QUEUE_PAGE_PLAINTEXT_BYTES = 700 * 1024;

// The pages are handed out again while the lease has at least this long to run; past that they are built anew, so a
// moderator is never pointed at a page the flush is about to unpin
const LEASE_SAFETY_MARGIN_MS = 60 * 1000;

type MaterializedPages = {
    key: Uint8Array; // never written to the database
    firstPageCid: string;
    allCids: string[];
    leaseUntilMs: number;
};

type QueueState = {
    stateId: string;
    // What the state was made for: the pending comments, what the community says about their authors, and who may read
    // them. A change of any makes a new state
    signature: string;
    pages?: MaterializedPages; // built on the first query that asks for this state
};

// The mod queue of a community that keeps it private (settings.modQueue.visibility, issue #717). Nothing about it is in
// the public record but `queries.modQueue.stateId`, a random value replaced whenever the queue or its readers change.
// The pages are encrypted with a key made for that state and handed, with their cid, to a moderator who asks through a
// communityQuery. The key lives in memory only: after a restart the queue gets a new state, a new key and new pages.
export class PrivateModQueue {
    private _community: LocalCommunity;
    private _log: Logger;
    private _state: QueueState | undefined = undefined;
    // answer() and stateIdForRecord() both read the queue and may replace the state. One at a time, so two moderators
    // asking together are given the same pages and the same key
    private _pending: Promise<unknown> = Promise.resolve();
    // The pages a query is adding to Kubo right now: leased, and not pinned yet or only just. See isBeingAdded()
    private _cidsBeingAdded: Set<string> = new Set();

    constructor(community: LocalCommunity) {
        this._community = community;
        this._log = community._log.child({ namespace: "private-mod-queue" });
        hideClassPrivateProps(this);
    }

    isEnabled(): boolean {
        return modQueueQueryRoles(this._community) !== undefined;
    }

    // What the community record publishes as `queries.modQueue`, undefined while the mod queue is public. The roles are
    // read once its turn came, with the state: read before, an edit made while it waited behind a query left the
    // record with the earlier roles next to a stateId made for the new ones
    async queriesForRecord(): Promise<NonNullable<CommunityIpfsType["queries"]>["modQueue"]> {
        return this._oneAtATime(async () => {
            const roles = modQueueQueryRoles(this._community);
            if (!roles) {
                this.reset(); // the mod queue is public: nothing to hand out, and no key to keep
                return undefined;
            }
            const state = this._currentState();
            this._renewLease(state);
            return { roles, stateId: state.stateId };
        });
    }

    // The answer to a `modQueue` query. Builds the pages of the current state if no query asked for it yet.
    // `refuseIfMayNoLongerAsk` throws if the asker lost the right to ask. It runs when the query's turn comes and again
    // once the pages are there, right before they are handed out: a query waits here for the ones before it and for
    // Kubo, and a role removed in that time must not be given the pages and their key
    async answer({ refuseIfMayNoLongerAsk }: { refuseIfMayNoLongerAsk: () => Promise<void> }): Promise<ModQueueQueryResult> {
        return this._oneAtATime(async (): Promise<ModQueueQueryResult> => {
            await refuseIfMayNoLongerAsk(); // no page is built for an asker who may not read it
            const result = await this._answerOfCurrentState();
            await refuseIfMayNoLongerAsk();
            return result;
        });
    }

    private async _answerOfCurrentState(): Promise<ModQueueQueryResult> {
        const state = this._currentState();
        // The queue changed since the record was built: the record still names another state, so publish this one
        if (this._community.queries?.modQueue?.stateId !== state.stateId) this._community._communityUpdateTrigger = true;

        // Pages whose lease is about to end, or whose pins a flush already took (a pending purge and stop() unpin
        // everything queued, whatever its time), are not handed out again: they are built anew under a new key
        if (
            state.pages &&
            (state.pages.leaseUntilMs - Date.now() < LEASE_SAFETY_MARGIN_MS ||
                !this._community._dbHandler.arePinsStillHeld(state.pages.allCids))
        )
            this._release(state);
        if (!state.pages) state.pages = await this._buildPages();
        this._renewLease(state);
        const pages = state.pages;
        if (!pages) return { stateId: state.stateId }; // an empty queue has no page and no key
        return {
            stateId: state.stateId,
            pageCids: { pendingApproval: pages.firstPageCid },
            key: uint8ArrayToString(pages.key, "base64")
        };
    }

    // Whether this page is being added to Kubo by a query that is being answered. The flush leaves such a page alone,
    // whatever its time: its lease is written before it is pinned, so a flush would find nothing to unpin, drop the
    // lease, and the page would then be pinned with nothing left to unpin it. It is flushed once it is built
    isBeingAdded(cid: string): boolean {
        return this._cidsBeingAdded.has(cid);
    }

    // The mod queue went public, or the community is stopping. The pages stay for the grace period every superseded
    // page gets, then the flush unpins them; the key is gone now
    reset(): void {
        if (this._state) this._release(this._state);
        this._state = undefined;
    }

    // For stop(): the same, once a query that is being answered has finished building its pages. A page is leased
    // before it is added to Kubo, so a flush that ran in between would take the lease and leave the pin for good
    async resetAfterPendingWork(): Promise<void> {
        await this._oneAtATime(async () => this.reset());
    }

    private _oneAtATime<T>(work: () => Promise<T>): Promise<T> {
        const result = this._pending.then(work, work);
        this._pending = result.catch(() => {});
        return result;
    }

    // What the pages of the queue would hold: each pending comment and what the community says about its author
    // (a ban, a flair), which is signed into the comment update next to it. A moderator who bans the author of
    // a queued comment changes the page and not the set of comments, and has to be told to ask again
    private _pendingCommentsAndTheirAuthors(): [cid: string, authorInCommunity: string][] {
        const dbHandler = this._community._dbHandler;
        const authors = new Map<string, string>();
        return dbHandler.queryCidsAndAuthorsOfPendingComments().map(({ cid, authorSignerAddress }) => {
            let author = authors.get(authorSignerAddress);
            if (author === undefined) {
                // Not the author's scores nor their last comment: anyone changes those with a vote on, or the author
                // with, a public comment, and a stateId that moved with them would tell the public record's readers
                // that this author has a comment in the queue, and have the pages encrypted again at every vote
                const { postScore, replyScore, lastCommentCid, ...setByTheCommunity } =
                    dbHandler.queryCommunityAuthor(authorSignerAddress) ?? {};
                author = deterministicStringify(setByTheCommunity);
                authors.set(authorSignerAddress, author);
            }
            return [cid, author];
        });
    }

    private _currentState(): QueueState {
        const signature = sha256(
            JSON.stringify([
                this._pendingCommentsAndTheirAuthors(),
                deterministicStringify(this._community.roles ?? {}),
                modQueueQueryRoles(this._community) ?? [],
                // The key that signs the comment updates in the pages. A reader refuses updates signed by another key
                // than the one of the record it holds, so pages built under an earlier key must not be kept
                this._community.signer.publicKey
            ])
        );
        if (this._state?.signature === signature) return this._state;
        if (this._state) this._release(this._state);
        const newState: QueueState = { stateId: uint8ArrayToString(randomBytes(16), "base64url"), signature };
        this._state = newState;
        this._log("The private mod queue or its readers changed, new state", newState.stateId);
        return newState;
    }

    // Moves the time the flush unpins this state's pages to a grace period from now
    private _renewLease(state: QueueState): void {
        if (!state.pages) return;
        if (!this._community._dbHandler.arePinsStillHeld(state.pages.allCids)) {
            state.pages = undefined; // a flush took them; the next query builds them again
            return;
        }
        state.pages.leaseUntilMs = Date.now() + UNPIN_GRACE_PERIOD_MS;
        this._community._dbHandler.holdPinsUntil(state.pages.allCids, state.pages.leaseUntilMs);
    }

    // The state is not handed out anymore. A moderator who was given it may still be paging, so its pages keep the same
    // grace a superseded public page gets
    private _release(state: QueueState): void {
        if (!state.pages) return;
        // Only the pages that still have a lease: one a flush already unpinned must not be queued again
        if (this._community._dbHandler.arePinsStillHeld(state.pages.allCids))
            this._community._dbHandler.holdPinsUntil(state.pages.allCids, Date.now() + UNPIN_GRACE_PERIOD_MS);
        state.pages = undefined;
    }

    private async _buildPages(): Promise<MaterializedPages | undefined> {
        const pendingComments = this._community._dbHandler.queryCommentsPendingApproval();
        if (pendingComments.length === 0) return undefined;
        const queuedComments = await Promise.all(
            pendingComments.map((comment) => this._community._pageGenerator._bundleLatestCommentUpdateWithQueuedComments(comment))
        );
        const chunks = chunkQueuedComments(queuedComments);

        const key = generateAes256GcmKey();
        const kuboRpcClient = this._community._clientsManager.getDefaultKuboRpcClient();
        const cids: string[] = new Array(chunks.length);
        const leaseUntilMs = Date.now() + UNPIN_GRACE_PERIOD_MS;
        const cidsBeingAdded: string[] = [];
        try {
            // Last page first, so each page knows the cid of the encrypted page after it
            for (let i = chunks.length - 1; i >= 0; i--) {
                const page: ModQueuePageIpfs = { comments: chunks[i] };
                if (cids[i + 1]) page.nextCid = cids[i + 1];
                const content = deterministicStringify(encodeEncrypted(await encryptStringAes256Gcm(deterministicStringify(page), key)));
                // Leased before it is pinned: if the process dies in between, the flush finds the row and unpins the
                // page. Until all pages are built the flush leaves them alone, see isBeingAdded()
                const cid = await calculateIpfsCidV0(content);
                cidsBeingAdded.push(cid);
                this._cidsBeingAdded.add(cid);
                this._community._dbHandler.holdPinsUntil([cid], leaseUntilMs);
                const addRes = await retryKuboIpfsAddAndProvide({
                    ipfsClient: kuboRpcClient._client,
                    log: this._log,
                    content,
                    addOptions: { pin: true },
                    provideOptions: { recursive: true },
                    provideInBackground: true
                });
                cids[i] = addRes.path;
            }
        } finally {
            for (const cid of cidsBeingAdded) this._cidsBeingAdded.delete(cid);
        }
        this._log(`Encrypted the private mod queue into ${cids.length} pages for ${queuedComments.length} pending comments`);
        return { key, firstPageCid: cids[0], allCids: cids, leaseUntilMs };
    }
}

// Every page is filled up to the same size, see PRIVATE_MOD_QUEUE_PAGE_PLAINTEXT_BYTES. A comment is at most 40kb, so
// one always fits
export function chunkQueuedComments(
    queuedComments: ModQueueCommentInPage[],
    maxPageBytes = PRIVATE_MOD_QUEUE_PAGE_PLAINTEXT_BYTES
): ModQueueCommentInPage[][] {
    const wrapperBytes = Buffer.byteLength(JSON.stringify({ comments: [], nextCid: "Qm".padEnd(46, "a") }));
    const chunks: ModQueueCommentInPage[][] = [];
    let current: ModQueueCommentInPage[] = [];
    let currentBytes = wrapperBytes;
    for (const queuedComment of queuedComments) {
        const commentBytes = Buffer.byteLength(JSON.stringify(queuedComment)) + 1; // and its comma
        if (current.length > 0 && currentBytes + commentBytes > maxPageBytes) {
            chunks.push(current);
            current = [];
            currentBytes = wrapperBytes;
        }
        current.push(queuedComment);
        currentBytes += commentBytes;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
}
