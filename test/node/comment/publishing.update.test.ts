import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import Logger from "@pkcprotocol/pkc-logger";
import signers from "../../fixtures/signers.js";
import { DbHandler } from "../../../dist/node/runtime/node/community/db-handler.js";
import { calculateNewCommentUpdate } from "../../../dist/node/runtime/node/community/local-community/comment-updates.js";
import { timestamp } from "../../../dist/node/util.js";
import { createSigner } from "../../../dist/node/signer/index.js";
import { calculateIpfsCid as calculateIpfsCidV0Lib } from "../../../dist/node/ipfs-cid.js";
import type {
    CommentUpdateType,
    DbRepliesFormat,
    CommentsTableRowInsert,
    CommentWithinRepliesPostsPageJson,
    CommentIpfsType
} from "../../../dist/node/publications/comment/types.js";
import type { JsonSignature } from "../../../dist/node/signer/types.js";
import { describe, it } from "vitest";

// Free signer/verify helpers and raw clients take a required log (issue #493); tests use the process-default root
const testLog = Logger({ namespace: "pkc-js:test:publishing" });

// Test-specific interfaces
interface PublishingTestContext {
    rowsByDepth: Map<number, CommentsTableRowInsert>;
    expectedUpdates: Map<string, CommentUpdateType>;
    calculateUpdate: (commentRow: CommentsTableRowInsert) => Promise<{
        newCommentUpdate: CommentUpdateType & { replies?: { pages?: { best?: { comments: { cid: string }[] } } } };
        localMfsPath: string | undefined;
        newCommentUpdateToWriteToDb: { replies?: DbRepliesFormat };
    }>;
    cleanup: () => Promise<void>;
}

interface MockPageGeneratorResult {
    singlePreloadedPage: Record<string, { comments: CommentWithinRepliesPostsPageJson[] }>;
    flatSortNames?: string[];
}

// Test constants
const SUBPLEBBIT_ADDRESS = signers[0].address;
const PROTOCOL_VERSION = "1.0.0";
const MOCK_SIGNATURE: JsonSignature = {
    type: "ed25519",
    signature: "mocksignature",
    publicKey: "mockpublickey",
    signedPropertyNames: ["author", "content", "timestamp", "subplebbitAddress"]
};
const depthsToTest = [1, 2, 3, 15, 30];

// Calculates against a fake community with no sort registry, so it cannot run over RPC
describeSkipIfRpc("comment.update publishing depth coverage", function () {
    // The row has to describe the sorts this CommentUpdate was signed with, which only the generation that produced them
    // knows, not whatever the community's sorts are by the time the row is written (issue #477)
    it("stores the flat marker the page generation reported, on the row only", async () => {
        const context = await createPublishingTestContext({ targetDepth: 1, flatSortNames: ["newFlat"] });
        try {
            const result = await context.calculateUpdate(context.rowsByDepth.get(0)!);
            const stored = result.newCommentUpdateToWriteToDb.replies;
            expect(stored?.newFlat?.flat).to.equal(true);
            expect(stored?.best?.flat).to.be.undefined;
            expect(JSON.stringify(result.newCommentUpdate.replies)).to.not.include('"flat"');
        } finally {
            await context.cleanup();
        }
    });

    depthsToTest.forEach((depth) => {
        it(`Local community generates comment updates for replies at depth ${depth}`, async () => {
            const context = await createPublishingTestContext({ targetDepth: depth });
            try {
                const leafRow = context.rowsByDepth.get(depth);
                expect(leafRow, "Leaf comment should exist").to.exist;
                const leafResult = await context.calculateUpdate(leafRow!);
                const expectedLeaf = context.expectedUpdates.get(leafRow!.cid);

                expect(leafResult.newCommentUpdate.replyCount).to.equal(expectedLeaf!.replyCount);
                expect(leafResult.newCommentUpdate.childCount).to.equal(expectedLeaf!.childCount);
                expect(leafResult.newCommentUpdate.updatedAt).to.be.a("number");

                if (depth > 0) {
                    const parentRow = context.rowsByDepth.get(depth - 1);
                    const parentResult = await context.calculateUpdate(parentRow!);
                    const expectedParent = context.expectedUpdates.get(parentRow!.cid);

                    expect(parentResult.newCommentUpdate.replyCount).to.equal(expectedParent!.replyCount);
                    expect(parentResult.newCommentUpdate.childCount).to.equal(expectedParent!.childCount);

                    const replies = parentResult.newCommentUpdate.replies?.pages?.best?.comments || [];
                    expect(replies.map((reply) => reply.cid)).to.include(leafRow!.cid);
                    expect(leafResult.localMfsPath).to.be.undefined;
                } else {
                    expect(leafResult.localMfsPath).to.be.a("string");
                }
            } finally {
                await context.cleanup();
            }
        });
    });
});

async function createPublishingTestContext({
    targetDepth,
    flatSortNames
}: {
    targetDepth: number;
    flatSortNames?: string[];
}): Promise<PublishingTestContext> {
    const _dbHandler = await createTestDbHandler();
    const { rows, childrenByParent } = await seedCommentChain({
        depth: targetDepth,
        _dbHandler
    });
    const rowsByDepth = new Map(rows.map((row) => [row.depth, row]));
    const calculatedUpdates = new Map(
        rows.map((row) => [row.cid, _dbHandler.queryCalculatedCommentUpdate({ comment: row }) as CommentUpdateType])
    );
    const pageGenerator = new MockPageGenerator(childrenByParent, calculatedUpdates, flatSortNames);
    const signer = await createSigner();

    const commentUpdateVerificationCache = new Map<string, boolean>();
    const fakeSub = {
        _log: testLog,
        address: SUBPLEBBIT_ADDRESS,
        signer,
        _pageGenerator: pageGenerator,
        _postUpdatesBuckets: [86400, 604800, 2592000, 3153600000],
        _pkc: { validatePages: false },
        _clientsManager: { _pkc: { _memCaches: { commentUpdateVerificationCache } } },
        _cidsToUnPin: new Set<string>(),
        _mfsPathsToRemove: new Set<string>(),
        _dbHandler: {
            queryCommentUpdateTimestampBucketReplies: (): undefined => undefined,
            queryStoredCommentUpdate: (): undefined => undefined,
            queryCalculatedCommentUpdate: (opts: Parameters<DbHandler["queryCalculatedCommentUpdate"]>[0]) =>
                clone(calculatedUpdates.get(opts.comment.cid)),
            // No alias in this fixture, so no pseudonymityAuthorTag (issue #381): the comment is not aliased.
            queryPseudonymityAliasByCommentCid: (): undefined => undefined
        }
    };

    return {
        rowsByDepth,
        expectedUpdates: calculatedUpdates,
        calculateUpdate: (commentRow: CommentsTableRowInsert) =>
            calculateNewCommentUpdate({
                community: fakeSub as never,
                comment: commentRow as never,
                batchStartTimestamp: timestamp()
            }) as Promise<{
                newCommentUpdate: CommentUpdateType & { replies?: { pages?: { best?: { comments: { cid: string }[] } } } };
                localMfsPath: string | undefined;
                newCommentUpdateToWriteToDb: { replies?: DbRepliesFormat };
            }>,
        cleanup: async () => {
            await _dbHandler.destoryConnection();
        }
    };
}

async function createTestDbHandler(): Promise<DbHandler> {
    const communityAddress = `${SUBPLEBBIT_ADDRESS}-${Date.now()}-${Math.random()}`;
    const fakePKC = { noData: true };
    const fakeCommunity = { address: communityAddress, _pkc: fakePKC, _log: testLog };
    const handler = new DbHandler(fakeCommunity as never);
    await handler.initDbIfNeeded({ filename: ":memory:", fileMustExist: false });
    await handler.createOrMigrateTablesIfNeeded();
    return handler;
}

async function seedCommentChain({
    depth,
    _dbHandler
}: {
    depth: number;
    _dbHandler: DbHandler;
}): Promise<{ rows: CommentsTableRowInsert[]; childrenByParent: Map<string, CommentsTableRowInsert[]> }> {
    const rows: CommentsTableRowInsert[] = [];
    const childrenByParent = new Map<string, CommentsTableRowInsert[]>();
    const baseTimestamp = Math.floor(Date.now() / 1000);
    let rootCid: string | undefined;
    let previousCid: string | null = null;

    for (let curDepth = 0; curDepth <= depth; curDepth++) {
        const cid = await createMockCid(`publish-depth-${depth}-${curDepth}`);
        if (!rootCid) rootCid = cid;
        const timestamp = baseTimestamp + curDepth;
        const row: CommentsTableRowInsert = {
            cid,
            authorSignerAddress: `author-${cid}`,
            author: { address: `author-${cid}` },
            content: `content-${cid}`,
            title: curDepth === 0 ? `title-${cid}` : null,
            communityPublicKey: SUBPLEBBIT_ADDRESS,
            communityName: undefined,
            timestamp,
            depth: curDepth,
            postCid: rootCid,
            parentCid: curDepth === 0 ? null : previousCid,
            signature: MOCK_SIGNATURE,
            protocolVersion: PROTOCOL_VERSION,
            pendingApproval: null,
            insertedAt: timestamp,
            flairs: null,
            spoiler: false,
            nsfw: false,
            previousCid: undefined,
            link: null,
            linkWidth: null,
            linkHeight: null,
            thumbnailUrl: null,
            thumbnailUrlWidth: null,
            thumbnailUrlHeight: null,
            extraProps: null
        };
        _dbHandler.insertComments([row as never]);
        rows.push(row);
        if (row.parentCid) {
            if (!childrenByParent.has(row.parentCid)) childrenByParent.set(row.parentCid, []);
            childrenByParent.get(row.parentCid)!.push(row);
        }
        previousCid = cid;
    }

    return { rows, childrenByParent };
}

class MockPageGenerator {
    childrenByParent: Map<string, CommentsTableRowInsert[]>;
    calculatedUpdates: Map<string, CommentUpdateType>;

    flatSortNames?: string[];

    constructor(
        childrenByParent: Map<string, CommentsTableRowInsert[]>,
        calculatedUpdates: Map<string, CommentUpdateType>,
        flatSortNames?: string[]
    ) {
        this.childrenByParent = childrenByParent;
        this.calculatedUpdates = calculatedUpdates;
        this.flatSortNames = flatSortNames;
    }

    async generatePostPages(comment: { cid: string }): Promise<MockPageGeneratorResult | undefined> {
        return this._buildPagePayload(comment.cid);
    }

    async generateReplyPages(comment: { cid: string }): Promise<MockPageGeneratorResult | undefined> {
        return this._buildPagePayload(comment.cid);
    }

    _buildPagePayload(parentCid: string): MockPageGeneratorResult | undefined {
        const children = this.childrenByParent.get(parentCid);
        if (!children || children.length === 0) return undefined;
        const page = {
            comments: children.map((childRow) => buildRepliesPageEntry(childRow, clone(this.calculatedUpdates.get(childRow.cid))))
        };
        return {
            singlePreloadedPage: { best: page, ...Object.fromEntries((this.flatSortNames ?? []).map((sortName) => [sortName, page])) },
            ...(this.flatSortNames ? { flatSortNames: this.flatSortNames } : {})
        };
    }
}

function buildRepliesPageEntry(row: CommentsTableRowInsert, commentUpdate: CommentUpdateType): CommentWithinRepliesPostsPageJson {
    const author = {
        address: row.authorSignerAddress,
        displayName: `Author-${row.authorSignerAddress.slice(-4)}`,
        shortAddress: `${row.authorSignerAddress.slice(0, 4)}…${row.authorSignerAddress.slice(-4)}`
    };
    const communityAddress = row.communityPublicKey ?? "";
    const comment: CommentIpfsType = {
        cid: row.cid,
        postCid: row.postCid,
        depth: row.depth,
        communityPublicKey: row.communityPublicKey,
        timestamp: row.timestamp,
        content: row.content,
        signature: MOCK_SIGNATURE,
        author,
        protocolVersion: PROTOCOL_VERSION,
        spoiler: false,
        nsfw: false,
        ...(row.parentCid && { parentCid: row.parentCid }),
        ...(row.title && { title: row.title })
    } as never;
    const entry = {
        cid: row.cid,
        postCid: row.postCid,
        depth: row.depth,
        communityAddress,
        timestamp: row.timestamp,
        shortCid: row.cid.slice(0, 8),
        shortCommunityAddress: communityAddress.slice(0, 8),
        author,
        original: { content: row.content },
        commentUpdate,
        raw: { comment, commentUpdate },
        ...(row.parentCid && { parentCid: row.parentCid })
    };
    return entry as never;
}

async function createMockCid(seed: string): Promise<string> {
    return calculateIpfsCidV0Lib(`${seed}-${Date.now()}-${Math.random()}`);
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
