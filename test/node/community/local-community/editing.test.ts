// Unit tests for src/runtime/node/community/local-community/editing.ts.
// edit() / editPropsOnStartedCommunity / editPropsOnNotStartedCommunity orchestrate
// db + ipfs + registry mutation and have substantial integration coverage under
// test/node/community/edit.community.test.ts. Unit tests here focus on the leaf
// helpers (parseRolesToEdit, parseChallengesToEdit, movePostUpdatesFolderToNewAddress,
// validateNewAddressBeforeEditing) with stubbed dependencies.

import { describe, it, expect, vi } from "vitest";
import {
    edit,
    editPropsOnNotStartedCommunity,
    editPropsOnStartedCommunity,
    movePostUpdatesFolderToNewAddress,
    parseChallengesToEdit,
    parseRolesToEdit,
    validateNewAddressBeforeEditing
} from "../../../../dist/node/runtime/node/community/local-community/editing.js";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";
import type { CommunityEditOptions } from "../../../../dist/node/community/types.js";
import { PKCError } from "../../../../dist/node/pkc-error.js";
import { createMockNameResolver } from "../../../../dist/node/test/test-util.js";
import Logger from "@pkcprotocol/pkc-logger";

// Local-community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:editing" });

describe("editing: export shape", () => {
    it("exports all editing helpers", () => {
        expect(typeof edit).to.equal("function");
        expect(typeof editPropsOnNotStartedCommunity).to.equal("function");
        expect(typeof editPropsOnStartedCommunity).to.equal("function");
        expect(typeof movePostUpdatesFolderToNewAddress).to.equal("function");
        expect(typeof parseChallengesToEdit).to.equal("function");
        expect(typeof parseRolesToEdit).to.equal("function");
        expect(typeof validateNewAddressBeforeEditing).to.equal("function");
    });
});

describe("editing: parseRolesToEdit", () => {
    it("omits roleAddresses whose value is undefined/null (i.e. role removals)", async () => {
        const community = {
            _log: testLog,
            _clientsManager: { resolveAuthorNameIfNeeded: vi.fn() },
            _pkc: { _timeouts: { "resolve-author-name": 1000 } }
        } as unknown as LocalCommunity;

        const raw: NonNullable<CommunityEditOptions["roles"]> = {
            "12D3KoooSignerAddress1": { role: "moderator" },
            // null/undefined entries get pruned
            "12D3KoooSignerAddress2": null as unknown as { role: "moderator" }
        };

        const result = await parseRolesToEdit(community, raw);
        expect(result).to.deep.equal({ "12D3KoooSignerAddress1": { role: "moderator" } });
    });

    it("throws ERR_ROLE_ADDRESS_NAME_COULD_NOT_BE_RESOLVED when a domain role address can't resolve", async () => {
        const community = {
            _log: testLog,
            _clientsManager: {
                resolveAuthorNameIfNeeded: vi.fn().mockResolvedValue({ resolvedAuthorName: null })
            },
            _pkc: { _timeouts: { "resolve-author-name": 1000 } }
        } as unknown as LocalCommunity;

        const raw: NonNullable<CommunityEditOptions["roles"]> = {
            "alice.eth": { role: "moderator" }
        };

        await expect(parseRolesToEdit(community, raw)).rejects.toThrow(PKCError);
    });

    it("does not call the resolver for non-domain role addresses", async () => {
        const resolveAuthorNameIfNeeded = vi.fn();
        const community = {
            _log: testLog,
            _clientsManager: { resolveAuthorNameIfNeeded },
            _pkc: { _timeouts: { "resolve-author-name": 1000 } }
        } as unknown as LocalCommunity;

        await parseRolesToEdit(community, { "12D3KoooSomeSignerKey": { role: "admin" } } as unknown as NonNullable<
            CommunityEditOptions["roles"]
        >);

        expect(resolveAuthorNameIfNeeded).not.toHaveBeenCalled();
    });
});

describe("editing: parseChallengesToEdit", () => {
    it("returns _usingDefaultChallenge=false for non-default challenge settings", async () => {
        const community = {
            _log: testLog,
            _pkc: { plugins: undefined }
        } as unknown as LocalCommunity;

        // text-math is not the default-question challenge, so _usingDefaultChallenge should be false.
        const result = await parseChallengesToEdit(community, [{ name: "text-math", options: {} }]);
        expect(result._usingDefaultChallenge).to.equal(false);
        expect(Array.isArray(result.challenges)).to.equal(true);
    });
});

// Issue #636. Names are compared as exact strings, and a publication whose author.name has an uppercase letter is
// rejected (issue #447), so an entry spelled with one can never match anybody: a blacklist entry `Spammer.bso` would
// silently let `spammer.bso` through. The owner is told when saving the list instead. Only the list being edited is
// checked: entries stored before this rule are left alone and never stop a community from starting.
describe("editing: a name with an uppercase letter is rejected in the lists an owner types (#636)", () => {
    const communityWithResolver = () => {
        const resolveAuthorNameIfNeeded = vi.fn().mockResolvedValue({ resolvedAuthorName: "12D3KoooResolved" });
        const community = {
            _log: testLog,
            address: "board.bso",
            _clientsManager: { resolveAuthorNameIfNeeded },
            // What "normalized" means comes from the resolver that can resolve the name (issue #673)
            _pkc: { plugins: undefined, nameResolvers: [createMockNameResolver()], _timeouts: { "resolve-author-name": 1000 } }
        } as unknown as LocalCommunity;
        return { community, resolveAuthorNameIfNeeded };
    };

    for (const roleName of ["Mod.bso", "mod.BSO", "Mod.eth", "Mod.sol"])
        it(`parseRolesToEdit rejects the role key ${roleName} before resolving it`, async () => {
            const { community, resolveAuthorNameIfNeeded } = communityWithResolver();
            const roles = { [roleName]: { role: "moderator" } } as unknown as NonNullable<CommunityEditOptions["roles"]>;

            await expect(parseRolesToEdit(community, roles)).rejects.toMatchObject({ code: "ERR_ROLE_ADDRESS_NAME_NOT_NORMALIZED" });
            expect(resolveAuthorNameIfNeeded).not.toHaveBeenCalled();
        });

    it("parseRolesToEdit accepts a lowercase name, a key with uppercase letters, and the removal of a capitalized entry", async () => {
        const { community } = communityWithResolver();
        const roles = {
            "mod.bso": { role: "moderator" },
            "12D3KooWSignerKeyWithUppercase": { role: "admin" },
            // how an owner deletes an entry stored before this rule
            "Old.eth": null
        } as unknown as NonNullable<CommunityEditOptions["roles"]>;

        expect(await parseRolesToEdit(community, roles)).to.deep.equal({
            "mod.bso": { role: "moderator" },
            "12D3KooWSignerKeyWithUppercase": { role: "admin" }
        });
    });

    it("parseChallengesToEdit rejects an exclude name with an uppercase letter", async () => {
        const { community } = communityWithResolver();

        await expect(
            parseChallengesToEdit(community, [{ name: "text-math", options: {}, exclude: [{ names: ["friend.bso", "Friend.bso"] }] }])
        ).rejects.toMatchObject({ code: "ERR_CHALLENGE_EXCLUDE_NAME_NOT_NORMALIZED" });
    });

    for (const challengeName of ["blacklist", "whitelist"])
        it(`parseChallengesToEdit rejects a ${challengeName} address that is a name with an uppercase letter`, async () => {
            const { community } = communityWithResolver();

            await expect(
                parseChallengesToEdit(community, [{ name: challengeName, options: { addresses: "ok.bso, Spammer.bso" } }])
            ).rejects.toMatchObject({ code: "ERR_CHALLENGE_ADDRESS_LIST_NAME_NOT_NORMALIZED" });
        });

    it("parseChallengesToEdit accepts lowercase names and keys with uppercase letters", async () => {
        const { community } = communityWithResolver();

        const result = await parseChallengesToEdit(community, [
            { name: "blacklist", options: { addresses: "spammer.bso,12D3KooWSignerKeyWithUppercase" } },
            { name: "text-math", options: {}, exclude: [{ names: ["friend.bso"] }] }
        ]);
        expect(result.challenges).to.have.length(2);
    });
});

describe("editing: validateNewAddressBeforeEditing", () => {
    it("rejects domain addresses that contain capital letters", async () => {
        const log = Logger({ namespace: "pkc-js-test:editing" });
        const community = {
            _log: testLog,
            address: "old.bso",
            _pkc: { communities: [], nameResolvers: [createMockNameResolver()] },
            _assertDomainResolvesCorrectly: vi.fn().mockResolvedValue(undefined)
        } as unknown as LocalCommunity;

        await expect(validateNewAddressBeforeEditing(community, "MixedCase.bso", log)).rejects.toMatchObject({
            code: "ERR_COMMUNITY_NAME_NOT_NORMALIZED",
            details: { normalizedName: "mixedcase.bso" }
        });
    });

    it("rejects when an equivalent address already exists in pkc.communities", async () => {
        const log = Logger({ namespace: "pkc-js-test:editing" });
        const community = {
            _log: testLog,
            address: "old.bso",
            signer: { address: "12D3KooWOldCommunityKey" },
            _pkc: { communities: [{ name: "new.bso", publicKey: "12D3KooWExistingCommunityKey", address: "new.bso", started: false }] },
            _assertDomainResolvesCorrectly: vi.fn().mockResolvedValue(undefined)
        } as unknown as LocalCommunity;

        await expect(validateNewAddressBeforeEditing(community, "new.bso", log)).rejects.toThrow(PKCError);
    });

    it("rejects when the new address is another listed community's key", async () => {
        const log = Logger({ namespace: "pkc-js-test:editing" });
        const community = {
            _log: testLog,
            address: "old.bso",
            signer: { address: "12D3KooWOldCommunityKey" },
            _pkc: { communities: [{ name: "new.bso", publicKey: "12D3KooWExistingCommunityKey", address: "new.bso", started: false }] },
            _assertDomainResolvesCorrectly: vi.fn().mockResolvedValue(undefined)
        } as unknown as LocalCommunity;

        await expect(validateNewAddressBeforeEditing(community, "12D3KooWExistingCommunityKey", log)).rejects.toThrow(PKCError);
    });

    // No publicKey: a domain-addressed community has none until it publishes its first record, so the key to skip its own
    // entry by is the signer's
    it("does not count the community's own entry, matched by key, when moving to an alias of its own name", async () => {
        const log = Logger({ namespace: "pkc-js-test:editing" });
        const community = {
            _log: testLog,
            address: "old.bso",
            publicKey: undefined,
            signer: { address: "12D3KooWOldCommunityKey" },
            _pkc: { communities: [{ name: "old.bso", publicKey: "12D3KooWOldCommunityKey", address: "old.bso", started: false }] },
            _assertDomainResolvesCorrectly: vi.fn().mockResolvedValue(undefined)
        } as unknown as LocalCommunity;

        await validateNewAddressBeforeEditing(community, "old.eth", log);
    });

    it("passes through for a fresh lowercase address", async () => {
        const log = Logger({ namespace: "pkc-js-test:editing" });
        const assertSpy = vi.fn().mockResolvedValue(undefined);
        const community = {
            _log: testLog,
            address: "old.bso",
            signer: { address: "12D3KooWOldCommunityKey" },
            _pkc: { communities: [{ name: "old.bso", publicKey: "12D3KooWOldCommunityKey", address: "old.bso", started: false }] },
            _assertDomainResolvesCorrectly: assertSpy
        } as unknown as LocalCommunity;

        // Should not throw — note _assertDomainResolvesCorrectly is called fire-and-forget.
        await validateNewAddressBeforeEditing(community, "new.bso", log);
        // assertSpy is invoked synchronously inside the helper (we don't await it).
        expect(assertSpy).toHaveBeenCalledWith("new.bso");
    });
});

describe("editing: movePostUpdatesFolderToNewAddress", () => {
    it("calls files.mv with old and new MFS paths", async () => {
        const mv = vi.fn().mockResolvedValue(undefined);
        const community = {
            _log: testLog,
            address: "community.bso",
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { files: { mv } } }) }
        } as unknown as LocalCommunity;

        await movePostUpdatesFolderToNewAddress(community, "old.bso", "new.bso");
        expect(mv).toHaveBeenCalledWith("/old.bso", "/new.bso");
    });

    it("swallows a 'file does not exist' error (folder may not have been created yet)", async () => {
        const mv = vi.fn().mockRejectedValue(new Error("file does not exist"));
        const community = {
            _log: testLog,
            address: "community.bso",
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { files: { mv } } }) }
        } as unknown as LocalCommunity;

        await movePostUpdatesFolderToNewAddress(community, "old.bso", "new.bso");
        expect(mv).toHaveBeenCalled();
    });

    it("rethrows non-'file does not exist' kubo errors", async () => {
        const mv = vi.fn().mockRejectedValue(new Error("kubo: permission denied"));
        const community = {
            _log: testLog,
            address: "community.bso",
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: { files: { mv } } }) }
        } as unknown as LocalCommunity;

        await expect(movePostUpdatesFolderToNewAddress(community, "old.bso", "new.bso")).rejects.toThrow("permission denied");
    });
});
