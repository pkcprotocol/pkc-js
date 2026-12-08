import { describe, it, expect } from "vitest";
import signers from "../fixtures/signers.js";
import { mockNormalizeName, mockPKCV2, setExtraPropOnCommentAndSign } from "../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../helpers/conditional-tests.js";
import { NameResolverSchema } from "../../dist/node/schema.js";
import type { NameResolverInterface } from "../../dist/node/schema.js";

// Issue #673. A name is valid only in its normalized form, and names are compared as exact strings. What "normalized"
// means belongs to the naming system of the TLD, so pkc-js asks the resolver that can resolve the name: every resolver
// has a synchronous `normalize`, and pkc-js only tests `normalize(name) === name`. It never rewrites a name, and it
// never calls resolve() with a spelling the resolver would change (bso-resolver throws for one).

const signerAddress = signers[3].address;

// A resolver that behaves like bso-resolver: it only resolves `.bso`, it throws when asked for a spelling it would
// normalize, and it has no normalized spelling for a name with a zero-width joiner.
function createStrictResolver() {
    const resolvedNames: string[] = [];
    const resolver: NameResolverInterface = {
        key: "strict-resolver",
        provider: "strict-provider",
        canResolve: ({ name }) => name.toLowerCase().endsWith(".bso"),
        normalize: ({ name }) => {
            if (name.includes("‍")) throw Error(`${JSON.stringify(name)} has a disallowed character`);
            return mockNormalizeName({ name });
        },
        resolve: async ({ name }) => {
            resolvedNames.push(name);
            if (mockNormalizeName({ name }) !== name) throw Error(`${JSON.stringify(name)} is not in normalized form`);
            return { publicKey: signerAddress };
        }
    };
    return { resolver, resolvedNames };
}

const variants: [string, string, string | undefined][] = [
    ["an ASCII capital", "Bot.bso", "bot.bso"],
    ["a capital in the TLD", "bot.BSO", "bot.bso"],
    ["a non-ASCII capital", "bÖt.bso", "böt.bso"],
    ["a soft hyphen", "bo­t.bso", "bot.bso"],
    ["a character with no normalized spelling", "bo‍t.bso", undefined]
];

describe("NameResolverSchema requires normalize", () => {
    const { resolver } = createStrictResolver();

    it("accepts a resolver with normalize", () => {
        expect(NameResolverSchema.safeParse(resolver).success).to.be.true;
    });

    it("rejects a resolver without normalize", () => {
        const { normalize: _normalize, ...withoutNormalize } = resolver;
        expect(NameResolverSchema.safeParse(withoutNormalize).success).to.be.false;
    });
});

// RPC clients hold no nameResolvers (functions are not serializable over RPC), so they can not test a spelling: their
// RPC server does. Every case below needs a resolver on the instance under test.
describeSkipIfRpc("A name that is not in normalized form", () => {
    const createPkc = async () => {
        const strict = createStrictResolver();
        const pkc = await mockPKCV2({ remotePKC: true, mockResolve: false, pkcOptions: { nameResolvers: [strict.resolver] } });
        return { pkc, ...strict };
    };

    describe("is never passed to resolve(), and has no record", () => {
        for (const [label, name] of variants) {
            it(`author name with ${label}`, async () => {
                const { pkc, resolvedNames } = await createPkc();
                // null is the definitive "no record", which is what makes nameResolved false and is not retried. A
                // throw from the resolver would have been ERR_ALL_NAME_RESOLVERS_FAILED, "ask again later"
                expect(await pkc._clientsManager.resolveAuthorNameIfNeeded({ authorName: name })).to.deep.equal({
                    resolvedAuthorName: null
                });
                expect(await pkc._clientsManager.resolveCommunityNameIfNeeded({ communityName: name })).to.be.null;
                expect(resolvedNames).to.deep.equal([]);
                await pkc.destroy();
            });
        }

        it("control: the normalized spelling is resolved", async () => {
            const { pkc, resolvedNames } = await createPkc();
            expect(await pkc._clientsManager.resolveAuthorNameIfNeeded({ authorName: "böt.bso" })).to.deep.equal({
                resolvedAuthorName: signerAddress
            });
            expect(resolvedNames).to.deep.equal(["böt.bso"]);
            await pkc.destroy();
        });
    });

    // BSIP-10: the form is tested once, with every resolver that can resolve the name, before any lookup. Two resolvers
    // for one TLD can disagree, for example when they are built on different Unicode tables, and one that rejects the
    // spelling decides it, whatever order the resolvers are in.
    it("is not resolved by any resolver when one resolver that can resolve it rejects the spelling", async () => {
        const name = "new-emoji.bso";
        const rejecting: NameResolverInterface = {
            key: "older-tables",
            provider: "older-provider",
            canResolve: ({ name }) => name.endsWith(".bso"),
            normalize: () => {
                throw Error("disallowed character");
            },
            resolve: async () => {
                throw Error("must not be asked");
            }
        };
        const accepted: string[] = [];
        const accepting: NameResolverInterface = {
            key: "newer-tables",
            provider: "newer-provider",
            canResolve: ({ name }) => name.endsWith(".bso"),
            normalize: ({ name }) => name,
            resolve: async ({ name }) => {
                accepted.push(name);
                return { publicKey: signerAddress };
            }
        };
        for (const nameResolvers of [
            [rejecting, accepting],
            [accepting, rejecting]
        ]) {
            const pkc = await mockPKCV2({ remotePKC: true, mockResolve: false, pkcOptions: { nameResolvers } });
            expect(await pkc._clientsManager.resolveAuthorNameIfNeeded({ authorName: name, cache: { maxAge: 0 } })).to.deep.equal({
                resolvedAuthorName: null
            });
            await pkc.destroy();
        }
        expect(accepted).to.deep.equal([]);
    });

    describe("is refused when a publication is created, before signing", () => {
        for (const [label, name, normalizedName] of variants) {
            it(`author.name with ${label}`, async () => {
                const { pkc } = await createPkc();
                const error = await pkc
                    .createComment({ author: { name }, signer: signers[3], title: "t", content: "c", communityAddress: signers[0].address })
                    .catch((e) => e);
                expect(error.code).to.equal("ERR_AUTHOR_NAME_NOT_NORMALIZED");
                expect(error.details.authorName).to.equal(name);
                // The spelling to offer whoever typed the name. pkc-js does not apply it
                expect(error.details.normalizedName).to.equal(normalizedName);
                await pkc.destroy();
            });
        }

        it("control: the normalized spelling is accepted and published as typed", async () => {
            const { pkc } = await createPkc();
            const comment = await pkc.createComment({
                author: { name: "böt.bso" },
                signer: signers[3],
                title: "t",
                content: "c",
                communityAddress: signers[0].address
            });
            expect(comment.author.name).to.equal("böt.bso");
            await pkc.destroy();
        });
    });

    it("is refused as a community name", async () => {
        const { pkc } = await createPkc();
        const error = await pkc.createCommunity({ address: "Board.bso" }).catch((e) => e);
        expect(error.code).to.equal("ERR_COMMUNITY_NAME_NOT_NORMALIZED");
        expect(error.details.normalizedName).to.equal("board.bso");
        await pkc.destroy();
    });

    it("is not tested when no resolver can resolve the name: there is no definition of normalized to apply", async () => {
        const { pkc, resolvedNames } = await createPkc();
        // The strict resolver only takes .bso. Such a name can not be verified by this node either
        const comment = await pkc.createComment({
            author: { name: "Bot.other" },
            signer: signers[3],
            title: "t",
            content: "c",
            communityAddress: signers[0].address
        });
        expect(comment.author.name).to.equal("Bot.other");
        expect(resolvedNames).to.deep.equal([]);
        await pkc.destroy();
    });

    // What an RPC server does for its client, which signed the record without a resolver: publish() tests the signed
    // record before the exchange starts.
    it("is refused by publish() for a record that was signed with it, with nothing sent", async () => {
        const { pkc } = await createPkc();
        const comment = await pkc.createComment({
            author: { name: "bot.bso" },
            signer: signers[3],
            title: `name-normalization ${Date.now()}`,
            content: "c",
            communityAddress: signers[0].address
        });
        await setExtraPropOnCommentAndSign(comment, { author: { ...comment.raw.pubsubMessageToPublish?.author, name: "bo­t.bso" } }, true);

        const error = await comment.publish().catch((e) => e);
        expect(error.code).to.equal("ERR_AUTHOR_NAME_NOT_NORMALIZED");
        expect(error.details).to.deep.include({ authorName: "bo­t.bso", normalizedName: "bot.bso" });
        expect(comment.state).to.equal("stopped");
        expect(comment.publishingState).to.not.equal("succeeded");
        await pkc.destroy();
    });
});
