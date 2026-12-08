import {
    createMockNameResolver,
    generateMockPost,
    publishWithExpectedResult,
    resolveWhenConditionIsTrue,
    createSubWithNoChallenge,
    mockNormalizeName,
    mockPKCV2
} from "../../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import { messages } from "../../../../dist/node/errors.js";
import { timestamp } from "../../../../dist/node/util.js";
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import type { PKC } from "../../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { SignerType } from "../../../../dist/node/signer/types.js";

// Issue #673: bso-resolver used to normalize a name (ENSIP-15) and answer for the normalized name, so a spelling that
// is not in normalized form resolved to the same record and verified, while pkc-js compared it as an exact string. A
// ban is keyed on the signer and on the name, so the owner of a banned name pointed it at a new key, changed one
// character and kept posting. A name is now valid only in its normalized form, and what that form is comes from the
// resolver's `normalize`.
//
// The community's resolver below normalizes the way bso-resolver does, with the two ENSIP-15 mappings these tests
// use: every script is lowercased ("bÖt" -> "böt") and the soft hyphen U+00AD is dropped ("bo<U+00AD>t" -> "bot").
// Like bso-resolver, it throws when asked to resolve a spelling it would change.
// Skipped under RPC: the test starts a LocalCommunity and bans through it, which needs the community in this process.
describeSkipIfRpc("Issue #673: a name spelling that normalization would change, against a ban", () => {
    let pkc: PKC;
    // Publishes the variant spellings. It holds no name resolver, as an RPC client does not, so it can not test a
    // spelling itself and the record reaches the community.
    let publisherPkc: PKC;
    // Every name the community's resolver was asked to resolve
    const resolvedNames: string[] = [];
    let community: LocalCommunity;
    let moderatorSigner: SignerType;
    const records = new Map<string, string>();

    const bannedNames = ["bot673.bso", "böt673.bso"];
    const variantOf: Record<string, string> = { "böt673.bso": "bÖt673.bso", "bot673.bso": "bo­t673.bso" };
    const originalSigner: Record<string, SignerType> = {};

    const publishAs = async (name: string, signer: SignerType, publisher: PKC = pkc) =>
        generateMockPost({
            communityAddress: community.address,
            pkc: publisher,
            postProps: { author: { address: name }, signer }
        });

    beforeAll(async () => {
        pkc = await mockPKCV2({
            stubStorage: false,
            mockResolve: false,
            pkcOptions: {
                nameResolvers: [
                    createMockNameResolver({
                        normalize: mockNormalizeName,
                        resolveFunction: async ({ name }) => {
                            resolvedNames.push(name);
                            if (mockNormalizeName({ name }) !== name) throw Error(`${JSON.stringify(name)} is not in normalized form`);
                            const publicKey = records.get(name);
                            return publicKey ? { publicKey } : undefined;
                        }
                    })
                ]
            }
        });
        publisherPkc = await mockPKCV2({ stubStorage: false, mockResolve: false });
        community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });

        moderatorSigner = await pkc.createSigner();
        await community.edit({ roles: { [moderatorSigner.address]: { role: "moderator" } } });
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.roles?.[moderatorSigner.address]?.role === "moderator"
        });

        // Each name's owner publishes under the normalized spelling and is banned
        for (const name of bannedNames) {
            const signer = await pkc.createSigner();
            originalSigner[name] = signer;
            records.set(name, signer.address);
            const comment = await publishAs(name, signer);
            await publishWithExpectedResult({ publication: comment, expectedChallengeSuccess: true });
            const ban = await pkc.createCommentModeration({
                communityAddress: community.address,
                commentCid: comment.cid!,
                commentModeration: { author: { banExpiresAt: timestamp() + 600 }, reason: "issue 673 " + name },
                signer: moderatorSigner
            });
            await publishWithExpectedResult({ publication: ban, expectedChallengeSuccess: true });
        }
    });

    afterAll(async () => {
        await community.delete();
        await publisherPkc.destroy();
        await pkc.destroy();
    });

    for (const name of bannedNames) {
        describe(`banned name ${JSON.stringify(name)}`, () => {
            it.sequential("control: a new key behind the banned name, exact spelling, is banned by the name", async () => {
                const newSigner = await pkc.createSigner();
                records.set(name, newSigner.address);
                await publishWithExpectedResult({
                    publication: await publishAs(name, newSigner),
                    expectedChallengeSuccess: false,
                    expectedReason: messages.ERR_AUTHOR_IS_BANNED
                });
            });

            it.sequential("the banned key stays banned under the variant spelling (the ban is also keyed on the signer)", async () => {
                await publishWithExpectedResult({
                    publication: await publishAs(variantOf[name], originalSigner[name], publisherPkc),
                    expectedChallengeSuccess: false,
                    expectedReason: messages.ERR_AUTHOR_IS_BANNED
                });
            });

            it.sequential("the community rejects the variant spelling from a new key behind the banned name", async () => {
                const newSigner = await pkc.createSigner();
                records.set(name, newSigner.address);
                resolvedNames.length = 0;
                await publishWithExpectedResult({
                    publication: await publishAs(variantOf[name], newSigner, publisherPkc),
                    expectedChallengeSuccess: false,
                    expectedReason: messages.ERR_AUTHOR_NAME_NOT_NORMALIZED
                });
                expect(resolvedNames).to.deep.equal([]);
            });

            it.sequential("a client with the resolver refuses the variant before signing, and names the spelling to use", async () => {
                await expect(publishAs(variantOf[name], originalSigner[name])).rejects.toMatchObject({
                    code: "ERR_AUTHOR_NAME_NOT_NORMALIZED",
                    details: { authorName: variantOf[name], normalizedName: name }
                });
            });
        });
    }
});
