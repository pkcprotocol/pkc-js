// The challenge and page sort registries of a PKC instance (issue #775).
//
// They used to be plain objects, on the class (PKC.challenges, PKC.pageSorts) and on the instance (pkc.settings), that a
// consumer changed by assigning keys. Nothing could observe that, so every started community asked again on a timer.
// Now pkc.settings.challenges and pkc.settings.pageSorts hold everything available on the instance, built-ins
// included, each entry as { factory, source }, and the only way to change them is the four functions below, which
// emit `challengeschange` / `pagesortschange` with the names that changed.

import { describe, it, beforeEach, afterEach, expect } from "vitest";
import PKC from "../../../dist/node/index.js";
import * as packageExports from "../../../dist/node/index.js";
import { mockPKC, mockPKCNoDataPathWithOnlyKuboClient, resolveWhenConditionIsTrue } from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc, describeIfRpc } from "../../helpers/conditional-tests.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { PKCError } from "../../../dist/node/pkc-error.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { ChallengeFileFactoryInput, PageSortFileFactoryInput } from "../../../dist/node/community/types.js";

const makeChallenge = (description: string): ChallengeFileFactoryInput =>
    (() => ({
        type: "text/plain",
        description,
        getChallenge: async () => ({ success: true })
    })) as unknown as ChallengeFileFactoryInput;

const makePageSort = (description: string): PageSortFileFactoryInput =>
    (() => ({
        sortName: "registriesTestSort",
        description,
        score: ({ comment }: { comment: { timestamp: number } }) => comment.timestamp
    })) as unknown as PageSortFileFactoryInput;

const BUILT_IN_CHALLENGE = "question";
const BUILT_IN_PAGE_SORT = "hot";

describe("the registries are not on the PKC class any more (issue #775)", () => {
    it("PKC.challenges and PKC.pageSorts are gone, and so are the package's `challenges` and `pageSorts` exports", () => {
        expect(PKC).to.not.have.property("challenges");
        expect(PKC).to.not.have.property("pageSorts");
        expect(packageExports).to.not.have.property("challenges");
        expect(packageExports).to.not.have.property("pageSorts");
    });
});

// Skipped under RPC: these change the registries of a PKC that runs communities itself. On an RPC client the four
// functions throw, which the describe after this one covers.
describeSkipIfRpc("pkc.settings.challenges and pkc.settings.pageSorts (issue #775)", () => {
    let pkc: PKCType;
    const registered = makeChallenge("registered through the options");
    const registeredSort = makePageSort("registered through the options");

    beforeEach(async () => {
        pkc = await mockPKCNoDataPathWithOnlyKuboClient({
            pkcOptions: { challenges: { "from-options": registered }, pageSorts: { "from-options": registeredSort } }
        });
    });

    afterEach(async () => {
        await pkc.destroy();
    });

    it("hold the built-ins and what the options registered, each entry saying where it came from", () => {
        expect(pkc.settings.challenges[BUILT_IN_CHALLENGE].source).to.equal("built-in");
        expect(pkc.settings.challenges[BUILT_IN_CHALLENGE].factory).to.be.a("function");
        expect(pkc.settings.challenges["from-options"]).to.deep.equal({ factory: registered, source: "registered" });

        expect(pkc.settings.pageSorts[BUILT_IN_PAGE_SORT].source).to.equal("built-in");
        expect(pkc.settings.pageSorts[BUILT_IN_PAGE_SORT].factory).to.be.a("function");
        expect(pkc.settings.pageSorts["from-options"]).to.deep.equal({ factory: registeredSort, source: "registered" });
    });

    it("cannot be changed by assigning to them", () => {
        const entry = { factory: makeChallenge("assigned"), source: "registered" as const };
        expect(() => {
            (pkc.settings.challenges as Record<string, typeof entry>)["assigned"] = entry;
        }).to.throw(TypeError);
        expect(() => {
            delete (pkc.settings.challenges as Record<string, typeof entry>)["from-options"];
        }).to.throw(TypeError);
        expect(() => {
            delete (pkc.settings.pageSorts as Record<string, unknown>)["from-options"];
        }).to.throw(TypeError);
        expect(pkc.settings.challenges).to.not.have.property("assigned");
        expect(pkc.settings.challenges).to.have.property("from-options");
    });

    it("registerChallenges adds the entries and emits one challengeschange with their names", () => {
        const events: { names: string[] }[] = [];
        pkc.on("challengeschange", (event) => events.push(event));
        const first = makeChallenge("first");
        const second = makeChallenge("second");
        pkc.registerChallenges({ challenges: { first, second } });

        expect(pkc.settings.challenges["first"]).to.deep.equal({ factory: first, source: "registered" });
        expect(pkc.settings.challenges["second"]).to.deep.equal({ factory: second, source: "registered" });
        expect(pkc.settings.challenges["from-options"].factory, "what was registered before stays").to.equal(registered);
        expect(events).to.have.length(1);
        expect([...events[0].names].sort()).to.deep.equal(["first", "second"]);
    });

    it("registerChallenges names only the entries whose factory changed, and emits nothing when none did", () => {
        const events: { names: string[] }[] = [];
        pkc.on("challengeschange", (event) => events.push(event));
        pkc.registerChallenges({ challenges: { "from-options": registered } });
        expect(events, "the same factory again is no change").to.have.length(0);

        const replacement = makeChallenge("replacement");
        pkc.registerChallenges({ challenges: { "from-options": registered, replaced: replacement } });
        expect(events).to.deep.equal([{ names: ["replaced"] }]);
    });

    it("a registered challenge takes the place of the built-in of its name, and unregistering it brings the built-in back", () => {
        const builtIn = pkc.settings.challenges[BUILT_IN_CHALLENGE].factory;
        const events: { names: string[] }[] = [];
        pkc.on("challengeschange", (event) => events.push(event));
        const cover = makeChallenge("covers the built-in");

        pkc.registerChallenges({ challenges: { [BUILT_IN_CHALLENGE]: cover } });
        expect(pkc.settings.challenges[BUILT_IN_CHALLENGE]).to.deep.equal({ factory: cover, source: "registered" });

        pkc.unregisterChallenges({ names: [BUILT_IN_CHALLENGE] });
        expect(pkc.settings.challenges[BUILT_IN_CHALLENGE]).to.deep.equal({ factory: builtIn, source: "built-in" });
        expect(events).to.deep.equal([{ names: [BUILT_IN_CHALLENGE] }, { names: [BUILT_IN_CHALLENGE] }]);
    });

    it("unregisterChallenges removes what was registered, and does nothing for a name that is not registered or is only a built-in", () => {
        const events: { names: string[] }[] = [];
        pkc.on("challengeschange", (event) => events.push(event));

        pkc.unregisterChallenges({ names: ["never-registered", BUILT_IN_CHALLENGE] });
        expect(events).to.have.length(0);
        expect(pkc.settings.challenges[BUILT_IN_CHALLENGE].source, "a built-in cannot be removed").to.equal("built-in");

        pkc.unregisterChallenges({ names: ["from-options", "never-registered"] });
        expect(pkc.settings.challenges).to.not.have.property("from-options");
        expect(events).to.deep.equal([{ names: ["from-options"] }]);
    });

    it("registerPageSorts and unregisterPageSorts do the same for page sorts, with pagesortschange", () => {
        const builtIn = pkc.settings.pageSorts[BUILT_IN_PAGE_SORT].factory;
        const events: { names: string[] }[] = [];
        pkc.on("pagesortschange", (event) => events.push(event));
        const added = makePageSort("added");
        const cover = makePageSort("covers the built-in");

        pkc.registerPageSorts({ pageSorts: { added, [BUILT_IN_PAGE_SORT]: cover, "from-options": registeredSort } });
        expect(pkc.settings.pageSorts["added"]).to.deep.equal({ factory: added, source: "registered" });
        expect(pkc.settings.pageSorts[BUILT_IN_PAGE_SORT]).to.deep.equal({ factory: cover, source: "registered" });
        expect(events).to.have.length(1);
        expect([...events[0].names].sort()).to.deep.equal(["added", BUILT_IN_PAGE_SORT].sort());

        pkc.unregisterPageSorts({ names: ["added", BUILT_IN_PAGE_SORT, "never-registered"] });
        expect(pkc.settings.pageSorts).to.not.have.property("added");
        expect(pkc.settings.pageSorts[BUILT_IN_PAGE_SORT]).to.deep.equal({ factory: builtIn, source: "built-in" });
        expect(events).to.have.length(2);
        expect([...events[1].names].sort()).to.deep.equal(["added", BUILT_IN_PAGE_SORT].sort());
    });

    it("refuses an entry that is not a factory function, and registers nothing of that call", () => {
        const events: unknown[] = [];
        pkc.on("challengeschange", (event) => events.push(event));
        const notAFactory = pkc.settings.challenges["from-options"] as unknown as ChallengeFileFactoryInput; // an entry, not its factory
        let thrown: PKCError | undefined;
        try {
            pkc.registerChallenges({ challenges: { fine: makeChallenge("fine"), broken: notAFactory } });
        } catch (e) {
            thrown = e as PKCError;
        }
        expect(thrown?.code).to.equal("ERR_REGISTRY_ENTRY_IS_NOT_A_FACTORY");
        expect(thrown?.details.names).to.deep.equal(["broken"]);
        expect(pkc.settings.challenges).to.not.have.property("fine");
        expect(pkc.settings.challenges).to.not.have.property("broken");
        expect(events).to.have.length(0);
    });

    // An own "__proto__" key assigned on a plain object sets its prototype instead of adding an entry, so the name
    // would never be listed, every repeated call would emit an event and unregistering would do nothing
    it("refuses the name __proto__, which cannot be kept as an entry, and registers nothing of that call", () => {
        const challengeEvents: unknown[] = [];
        const pageSortEvents: unknown[] = [];
        pkc.on("challengeschange", (event) => challengeEvents.push(event));
        pkc.on("pagesortschange", (event) => pageSortEvents.push(event));
        const codeOf = (register: () => void): string | undefined => {
            try {
                register();
            } catch (e) {
                return (e as PKCError).code;
            }
            return undefined;
        };
        expect(
            codeOf(() => pkc.registerChallenges({ challenges: { fine: makeChallenge("fine"), ["__proto__"]: makeChallenge("no") } }))
        ).to.equal("ERR_REGISTRY_NAME_IS_RESERVED");
        expect(
            codeOf(() => pkc.registerPageSorts({ pageSorts: { fine: makePageSort("fine"), ["__proto__"]: makePageSort("no") } }))
        ).to.equal("ERR_REGISTRY_NAME_IS_RESERVED");
        expect(pkc.settings.challenges).to.not.have.property("fine");
        expect(pkc.settings.pageSorts).to.not.have.property("fine");
        expect(challengeEvents).to.have.length(0);
        expect(pageSortEvents).to.have.length(0);
    });

    it("a change of one instance does not reach another instance", async () => {
        const other = await mockPKCNoDataPathWithOnlyKuboClient();
        try {
            const events: unknown[] = [];
            other.on("challengeschange", (event) => events.push(event));
            pkc.registerChallenges({ challenges: { "only-here": makeChallenge("only here") } });
            expect(other.settings.challenges).to.not.have.property("only-here");
            expect(events).to.have.length(0);
        } finally {
            await other.destroy();
        }
    });
});

// Skipped under RPC: it starts a community in this process and replaces a challenge in this process's registry.
describeSkipIfRpc("a started community follows a registry change without waiting for its publish interval (issue #775)", () => {
    const CHALLENGE_NAME = "registry-event-challenge";
    // Longer than the test: nothing the community does on a timer can be what picks the change up
    const PUBLISH_INTERVAL_MS = 10 * 60 * 1000;
    let pkc: PKCType;
    let community: LocalCommunity;

    beforeEach(async () => {
        pkc = await mockPKC({ publishInterval: PUBLISH_INTERVAL_MS, challenges: { [CHALLENGE_NAME]: makeChallenge("v1") } });
        community = (await pkc.createCommunity({})) as LocalCommunity;
        await community.edit({ settings: { ...community.settings, challenges: [{ name: CHALLENGE_NAME }] } });
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        expect(community.challenges?.[0]?.description).to.equal("v1");
    });

    afterEach(async () => {
        await community.delete();
        await pkc.destroy();
    });

    it("a challenge the community uses is replaced: the record is published again with the new community.challenges", async () => {
        const updatedAtBefore = community.updatedAt!;
        pkc.registerChallenges({ challenges: { [CHALLENGE_NAME]: makeChallenge("v2") } });
        await resolveWhenConditionIsTrue({
            toUpdate: community,
            predicate: async () => community.challenges?.[0]?.description === "v2" && community.updatedAt! > updatedAtBefore
        });
        expect(community.challenges?.[0]?.description).to.equal("v2");
    });

    it("a challenge the community does not use is registered: no record is published for it", async () => {
        const updatedAtBefore = community.updatedAt!;
        pkc.registerChallenges({ challenges: { "somebody-elses-challenge": makeChallenge("unused") } });
        await new Promise((resolve) => setTimeout(resolve, 3000));
        expect(community.updatedAt).to.equal(updatedAtBefore);
    });
});

describeIfRpc("the registries of an RPC client (issue #775)", () => {
    let pkc: PKCType;

    beforeEach(async () => {
        pkc = await mockPKC();
    });

    afterEach(async () => {
        await pkc.destroy();
    });

    it("the four functions throw: a factory is a function and cannot be sent to the server", () => {
        const calls: (() => void)[] = [
            () => pkc.registerChallenges({ challenges: { any: makeChallenge("any") } }),
            () => pkc.unregisterChallenges({ names: ["any"] }),
            () => pkc.registerPageSorts({ pageSorts: { any: makePageSort("any") } }),
            () => pkc.unregisterPageSorts({ names: ["any"] })
        ];
        for (const call of calls) {
            let thrown: PKCError | undefined;
            try {
                call();
            } catch (e) {
                thrown = e as PKCError;
            }
            expect(thrown?.code).to.equal("ERR_CAN_NOT_CHANGE_REGISTRIES_OF_RPC_CLIENT");
        }
    });
});
