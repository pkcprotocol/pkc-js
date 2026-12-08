import {
    createMockNameResolver,
    createSubWithNoChallenge,
    mockNormalizeName,
    mockPKCV2,
    resolveWhenConditionIsTrue
} from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import type { PKC } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";

// Issue #673. A name is valid only in its normalized form, and a new name in any other spelling is refused. A name
// that is already in a published record is a different matter: the record is validly signed by its key, so it is not
// rejected, and the name it claims is simply not verified.
//
// The community below is named with a soft hyphen by a node whose resolver calls every spelling normalized, which
// stands in for a node from before the rule (the old check only refused an ASCII capital letter).
const storedName = "stor­ed-673.bso";

// Skipped under RPC: the test names a LocalCommunity through one PKC and reads it through others in this process, each
// with its own name resolver, and an RPC client holds no resolvers.
describeSkipIfRpc("A community whose published record claims a name that is not in normalized form", () => {
    let ownerPkc: PKC;
    let community: LocalCommunity;
    const records = new Map<string, string>();

    beforeAll(async () => {
        ownerPkc = await mockPKCV2({
            stubStorage: false,
            mockResolve: false,
            pkcOptions: { nameResolvers: [createMockNameResolver({ records, normalize: ({ name }) => name })] }
        });
        community = (await createSubWithNoChallenge({}, ownerPkc)) as LocalCommunity;
        records.set(storedName, community.signer.address);
        await community.edit({ address: storedName });
        await community.start();
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => typeof community.updatedAt === "number" && community.name === storedName
        });
    });

    afterAll(async () => {
        await community.delete();
        await ownerPkc.destroy();
    });

    describe("loaded by its key by a reader whose resolver normalizes", () => {
        let readerPkc: PKC;
        // Every name the reader's resolver was asked to resolve
        const resolvedNames: string[] = [];

        beforeAll(async () => {
            readerPkc = await mockPKCV2({
                remotePKC: true,
                stubStorage: false,
                mockResolve: false,
                pkcOptions: {
                    nameResolvers: [
                        createMockNameResolver({
                            normalize: mockNormalizeName,
                            // Like bso-resolver, it throws when asked for a spelling it would change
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
        });

        afterAll(async () => {
            await readerPkc.destroy();
        });

        it("loads, keeps the name the record claims, and marks it nameResolved: false without asking the resolver", async () => {
            const remote = await readerPkc.createCommunity({ address: community.signer.address });
            await remote.update();
            try {
                await resolveWhenConditionIsTrue({ toUpdate: remote, predicate: async () => typeof remote.updatedAt === "number" });
                // The record is not rejected, and the name is shown as written: pkc-js never rewrites a name
                expect(remote.name).to.equal(storedName);
                expect(remote.address).to.equal(community.signer.address);
                // false, not undefined: the resolver's verdict on this spelling is definite, so nothing is retried
                await resolveWhenConditionIsTrue({ toUpdate: remote, predicate: async () => remote.nameResolved === false });
                expect(resolvedNames).to.deep.equal([]);
            } finally {
                await remote.stop();
            }
        });

        it("is refused when asked for by that name", async () => {
            await expect(readerPkc.createCommunity({ address: storedName })).rejects.toMatchObject({
                code: "ERR_COMMUNITY_NAME_NOT_NORMALIZED",
                details: { normalizedName: mockNormalizeName({ name: storedName }) }
            });
        });
    });
});
