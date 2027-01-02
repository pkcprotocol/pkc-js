import { describe, it, beforeAll, afterAll, expect } from "vitest";
import path from "path";
import net from "node:net";
import PKC from "../../../dist/node/index.js";
import PKCWsServer from "../../../dist/node/rpc/src/index.js";
import { mockRpcServerPKC, mockRpcServerForTests, resolveWhenConditionIsTrue } from "../../../dist/node/test/test-util.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { RpcLocalCommunity } from "../../../dist/node/community/rpc-local-community.js";
import type { PKCError } from "../../../dist/node/pkc-error.js";
import type { PageSortFileFactory } from "../../../dist/node/community/types.js";
import type { PKCWsServerSettingsSerialized } from "../../../dist/node/rpc/src/types.js";

type PKCWsServerType = Awaited<ReturnType<typeof PKCWsServer.PKCWsServer>>;

// A custom page sort registered on the server only: newest first, but keyed under its own sortName.
const customNewestFirst: PageSortFileFactory = () => ({
    sortName: "custom-newest",
    description: "Newest first, registered through pkc.settings.pageSorts on the server",
    optionInputs: [],
    score: ({ comment }) => comment.timestamp
});

// A reply-dependent sort: the listing must carry `requireReplies` (a config UI shows what a sort costs) and drop the
// function, like every other file field.
const mostReplies: PageSortFileFactory = () => ({
    sortName: "most-replies",
    description: "Largest reply subtree first",
    optionInputs: [],
    requireReplies: true,
    score: ({ comment, replies }) => (replies?.length ?? 0) * 1e10 + comment.timestamp
});

const RPC_AUTH_KEY = "test-settings-page-sorts";

const getAvailablePort = async (startPort = 39760): Promise<number> => {
    for (let port = startPort; port < startPort + 100; port++) {
        try {
            return await new Promise<number>((resolve, reject) => {
                const server = net.createServer();
                server.unref();
                server.on("error", reject);
                server.listen(port, () => {
                    server.close(() => resolve(port));
                });
            });
        } catch {
            continue;
        }
    }
    throw new Error(`No available port found in range ${startPort}-${startPort + 99}`);
};

// The owner-facing configuration UI talks to the community over RPC, so the page sort registry and the
// validation failures have to survive serialization, same as settings.challenges (issue #73).
describe("pkc.settings.pageSorts over RPC", () => {
    let rpcServer: PKCWsServerType;
    let serverPKC: PKCType;
    let RPC_URL: string;

    beforeAll(async () => {
        serverPKC = await mockRpcServerPKC({ dataPath: path.join(process.cwd(), ".pkc-rpc-settings-page-sorts-test") });
        serverPKC.registerPageSorts({ pageSorts: { "custom-newest": customNewestFirst, "most-replies": mostReplies } });

        const rpcPort = await getAvailablePort();
        RPC_URL = `ws://localhost:${rpcPort}`;
        rpcServer = await PKCWsServer.PKCWsServer({
            port: rpcPort,
            authKey: RPC_AUTH_KEY,
            pkcOptions: { kuboRpcClientsOptions: ["http://localhost:15001/api/v0"], httpRoutersOptions: [], dataPath: serverPKC.dataPath }
        });
        const server = rpcServer as unknown as {
            _initPKC: (pkc: PKCType) => void;
            _createPKCInstanceFromSetSettings: (newOptions: Record<string, unknown>) => Promise<PKCType>;
        };
        server._initPKC(serverPKC);
        server._createPKCInstanceFromSetSettings = async (newOptions) => {
            const newPKC = await mockRpcServerPKC({
                dataPath: path.join(process.cwd(), ".pkc-rpc-settings-page-sorts-test"),
                ...newOptions
            });
            return newPKC;
        };
        mockRpcServerForTests(rpcServer);
    });

    afterAll(async () => {
        if (rpcServer) await rpcServer.destroy();
    });

    const connectClient = async () => {
        const clientPKC = await PKC({ pkcRpcClientsOptions: [RPC_URL], dataPath: undefined, httpRoutersOptions: [] });
        clientPKC.on("error", () => {}); // Prevent uncaught errors from WebSocket reconnection
        const rpcClient = clientPKC.clients.pkcRpcClients[RPC_URL];
        await resolveWhenConditionIsTrue({
            toUpdate: rpcClient,
            predicate: async () => Boolean(rpcClient.settings?.pageSorts),
            eventName: "settingschange"
        });
        return { clientPKC, settings: rpcClient.settings! };
    };

    it("RPC client receives the built-in and custom page sorts, minus their functions", async () => {
        const { clientPKC, settings } = await connectClient();
        expect(settings.pageSorts).to.be.an("object");
        for (const builtIn of ["hot", "new", "old", "best", "top", "topWeek", "active", "controversial", "newFlat", "oldFlat"])
            expect(settings.pageSorts![builtIn].sortName, builtIn).to.equal(builtIn);
        expect(settings.pageSorts!.active.scope).to.equal("posts");
        expect(settings.pageSorts!.newFlat.flat).to.be.true;
        expect(settings.pageSorts!.topWeek.defaultOptions).to.deep.equal({ maxAge: "1w" });
        expect(settings.pageSorts!["custom-newest"].description).to.include("registered through pkc.settings.pageSorts");
        expect(settings.pageSorts!["custom-newest"]).to.not.have.property("score");
        expect(settings.pageSorts!["most-replies"].requireReplies, "the listing says which sorts need the reply set").to.be.true;
        expect(settings.pageSorts!["most-replies"]).to.not.have.property("score");
        await clientPKC.destroy();
    });

    // A host that installs a sort package into the running server (bitsocial-cli's `page-sort install`, issue #411)
    // registers it on the server's pkc (issue #775). Connected clients see it without reconnecting, and are told which
    // name changed. It must not run the other settings-change handlers, which restart every started community.
    it("a page sort registered on the server reaches a connected client with pagesortschange, and nothing is restarted", async () => {
        const { clientPKC } = await connectClient();
        const rpcClient = clientPKC.clients.pkcRpcClients[RPC_URL];
        const server = rpcServer as unknown as {
            _onSettingsChange: Record<string, Record<number, (args: { newPKC: PKCType }) => Promise<void>>>;
        };
        let restartHandlerCalls = 0;
        server._onSettingsChange["fake-connection"] = { 1: async () => void restartHandlerCalls++ };
        const eventsOfClient: { names: string[] }[] = [];
        const settingsWhenTheEventArrived: (string | undefined)[] = [];
        clientPKC.on("pagesortschange", (event) => {
            eventsOfClient.push(event);
            settingsWhenTheEventArrived.push(rpcClient.settings?.pageSorts?.["late-sort"]?.description);
        });
        try {
            expect(rpcClient.settings?.pageSorts?.["late-sort"]).to.be.undefined;
            expect(rpcClient.settings?.pageSorts?.["custom-newest"]?.source).to.equal("registered");
            expect(rpcClient.settings?.pageSorts?.["hot"]?.source).to.equal("built-in");
            serverPKC.registerPageSorts({
                pageSorts: {
                    "late-sort": (() => ({
                        sortName: "late-sort",
                        description: "Registered after the client connected",
                        score: ({ comment }: { comment: { timestamp: number } }) => comment.timestamp
                    })) as unknown as PageSortFileFactory
                }
            });
            await resolveWhenConditionIsTrue({
                toUpdate: clientPKC,
                predicate: async () => eventsOfClient.length > 0,
                eventName: "pagesortschange"
            });
            expect(eventsOfClient).to.deep.equal([{ names: ["late-sort"] }]);
            expect(settingsWhenTheEventArrived, "settingschange comes before the event").to.deep.equal([
                "Registered after the client connected"
            ]);
            expect(rpcClient.settings!.pageSorts!["late-sort"].source).to.equal("registered");
            expect(restartHandlerCalls).to.equal(0);

            serverPKC.unregisterPageSorts({ names: ["late-sort"] });
            await resolveWhenConditionIsTrue({
                toUpdate: clientPKC,
                predicate: async () => eventsOfClient.length > 1,
                eventName: "pagesortschange"
            });
            expect(eventsOfClient[1]).to.deep.equal({ names: ["late-sort"] });
            expect(rpcClient.settings?.pageSorts?.["late-sort"]).to.be.undefined;
        } finally {
            serverPKC.unregisterPageSorts({ names: ["late-sort"] });
            delete server._onSettingsChange["fake-connection"];
            await clientPKC.destroy();
        }
    });

    it("the four register functions throw on a client: a factory cannot be sent to the server", async () => {
        const { clientPKC } = await connectClient();
        try {
            let thrown: PKCError | undefined;
            try {
                clientPKC.registerPageSorts({ pageSorts: { any: customNewestFirst } });
            } catch (e) {
                thrown = e as PKCError;
            }
            expect(thrown?.code).to.equal("ERR_CAN_NOT_CHANGE_REGISTRIES_OF_RPC_CLIENT");
        } finally {
            await clientPKC.destroy();
        }
    });

    it("an RpcLocalCommunity rejects a name the server does not have before the round trip, and accepts a registered one", async () => {
        const { clientPKC } = await connectClient();
        const community = (await clientPKC.createCommunity({})) as RpcLocalCommunity;
        try {
            let thrown: unknown;
            try {
                await community.edit({ settings: { ...community.settings, pages: { posts: [{ name: "not-on-server" }] } } });
            } catch (e) {
                thrown = e;
            }
            expect((thrown as PKCError)?.code).to.equal("ERR_RPC_CLIENT_PAGE_SORT_NAME_NOT_AVAILABLE_ON_SERVER");
            expect((thrown as PKCError).details.availablePageSorts).to.include("custom-newest");

            const pages = {
                posts: [{ name: "custom-newest", preloaded: true }, { name: "hot" }],
                replies: [{ name: "old", preloaded: true }]
            };
            await community.edit({ settings: { ...community.settings, pages } });
            expect(community.settings?.pages).to.deep.equal(pages);
            // publicOptions carries the full merged option set (the scope's reserved defaults here, nothing else was set)
            const exclusions = (removedDeletedApproved: "true" | "false") => ({
                pinnedFirst: "true",
                excludeRemovedComments: removedDeletedApproved,
                excludeDeletedComments: removedDeletedApproved,
                excludeCommentPendingApproval: "true",
                excludeCommentWithApprovedFalse: removedDeletedApproved
            });
            expect(community.pageSorts).to.deep.equal({
                posts: {
                    "custom-newest": {
                        name: "custom-newest",
                        description: "Newest first, registered through pkc.settings.pageSorts on the server",
                        publicOptions: exclusions("true")
                    },
                    hot: { name: "hot", description: "Reddit-style hot ranking: votes weighted by age", publicOptions: exclusions("true") }
                },
                replies: { old: { name: "old", description: "Oldest first", publicOptions: exclusions("false") } }
            });
        } finally {
            await community.delete();
            await clientPKC.destroy();
        }
    });

    // Issue #483: the owner-facing UI sets the wire key of an entry over RPC
    it("a sortName override round-trips over RPC and keys community.pageSorts", async () => {
        const { clientPKC } = await connectClient();
        const community = (await clientPKC.createCommunity({})) as RpcLocalCommunity;
        try {
            const pages = {
                posts: [
                    { name: "top", sortName: "topFortnight", options: { maxAge: "2w" }, preloaded: true },
                    { name: "top", sortName: "topYearly", options: { maxAge: "1y" } },
                    { name: "custom-newest", sortName: "latest" }
                ],
                replies: [{ name: "old", sortName: "chronological", preloaded: true }]
            };
            await community.edit({ settings: { ...community.settings, pages } });
            expect(community.settings?.pages).to.deep.equal(pages);
            expect(Object.keys(community.pageSorts?.posts ?? {})).to.deep.equal(["topFortnight", "topYearly", "latest"]);
            expect(community.pageSorts?.posts?.topFortnight).to.include({ name: "top" });
            expect(community.pageSorts?.posts?.topFortnight?.publicOptions?.maxAge).to.equal("2w");
            expect(community.pageSorts?.posts?.topYearly?.publicOptions?.maxAge).to.equal("1y");
            expect(community.pageSorts?.posts?.latest).to.include({
                name: "custom-newest",
                description: "Newest first, registered through pkc.settings.pageSorts on the server"
            });
            expect(Object.keys(community.pageSorts?.replies ?? {})).to.deep.equal(["chronological"]);
            expect(community.pageSorts?.replies?.chronological?.name).to.equal("old");

            // a fresh instance of the same community reads the stored settings back from the server
            const reloaded = (await clientPKC.createCommunity({ address: community.address })) as RpcLocalCommunity;
            expect(reloaded.settings?.pages).to.deep.equal(pages);
        } finally {
            await community.delete();
            await clientPKC.destroy();
        }
    });

    it("a duplicate between a sortName override and another entry's key is rejected over RPC with the resolved key", async () => {
        const { clientPKC } = await connectClient();
        const community = (await clientPKC.createCommunity({})) as RpcLocalCommunity;
        try {
            let thrown: unknown;
            try {
                await community.edit({
                    settings: {
                        ...community.settings,
                        pages: {
                            posts: [
                                { name: "hot", preloaded: true },
                                { name: "custom-newest", sortName: "hot" }, // collides with the built-in's own key
                                { name: "new", sortName: "latest" },
                                { name: "old", sortName: "latest" } // collides with the override above
                            ]
                        }
                    }
                });
            } catch (e) {
                thrown = e;
            }
            expect(thrown, "edit() over RPC should have thrown").to.exist;
            expect((thrown as PKCError).code).to.equal("ERR_PAGE_SORT_SETTINGS_VALIDATION_FAILED_FOR_PAGE_SORTS");
            const failures = (thrown as PKCError).details.failures as {
                scope: string;
                pageSortIndex: number;
                pageSortName: string;
                error: PKCError;
            }[];
            expect(failures.map((f) => [f.scope, f.pageSortIndex, f.pageSortName, f.error.code, f.error.details.sortName])).to.deep.equal([
                ["posts", 1, "custom-newest", "ERR_PAGE_SORT_DUPLICATE_SORT_NAME", "hot"],
                ["posts", 3, "old", "ERR_PAGE_SORT_DUPLICATE_SORT_NAME", "latest"]
            ]);
            expect(community.settings?.pages).to.be.undefined; // nothing persisted
        } finally {
            await community.delete();
            await clientPKC.destroy();
        }
    });

    it("a reserved object key as a sortName override is rejected over RPC and nothing is persisted", async () => {
        const { clientPKC } = await connectClient();
        const community = (await clientPKC.createCommunity({})) as RpcLocalCommunity;
        try {
            for (const reserved of ["__proto__", "constructor", "prototype", "toString"]) {
                let thrown: unknown;
                try {
                    await community.edit({ settings: { ...community.settings, pages: { posts: [{ name: "hot", sortName: reserved }] } } });
                } catch (e) {
                    thrown = e;
                }
                // the RPC client parses the edit params before sending them, so this is its zod error, not a server reply
                const issues = (thrown as { issues?: { path: (string | number)[]; message: string }[] } | undefined)?.issues;
                expect(issues, `${reserved} should have been rejected`).to.have.length(1);
                expect(issues![0].path.slice(-4), reserved).to.deep.equal(["pages", "posts", 0, "sortName"]);
                expect(issues![0].message).to.include("__proto__, constructor or prototype");
            }
            expect(community.settings?.pages).to.be.undefined;
        } finally {
            await community.delete();
            await clientPKC.destroy();
        }
    });

    it("the aggregated edit failure arrives intact on an RpcLocalCommunity", async () => {
        const { clientPKC } = await connectClient();
        const community = (await clientPKC.createCommunity({})) as RpcLocalCommunity;
        try {
            let thrown: unknown;
            try {
                await community.edit({
                    settings: {
                        ...community.settings,
                        pages: {
                            posts: [
                                { name: "hot", preloaded: true }, // valid
                                { name: "new", options: { maxAge: "soon" } }, // unparseable reserved option
                                { name: "newFlat" } // reply-only sort under posts
                            ]
                        }
                    }
                });
            } catch (e) {
                thrown = e;
            }
            expect(thrown, "edit() over RPC should have thrown").to.exist;
            expect((thrown as PKCError).code).to.equal("ERR_PAGE_SORT_SETTINGS_VALIDATION_FAILED_FOR_PAGE_SORTS");
            const failures = (thrown as PKCError).details.failures as {
                scope: string;
                pageSortIndex: number;
                pageSortName: string;
                error: PKCError;
            }[];
            expect(failures.map((f) => [f.scope, f.pageSortIndex, f.pageSortName, f.error.code])).to.deep.equal([
                ["posts", 1, "new", "ERR_PAGE_SORT_INVALID_RESERVED_OPTION"],
                ["posts", 2, "newFlat", "ERR_PAGE_SORT_SCOPE_MISMATCH"]
            ]);
            expect(failures[0].error.details.option).to.equal("maxAge");
            expect(community.settings?.pages).to.be.undefined; // nothing persisted
        } finally {
            await community.delete();
            await clientPKC.destroy();
        }
    });

    // Last in this file: setSettings replaces the server's pkc, and the tests above register on the first one.
    // A factory is a function no client can send, so the server hands the instance that replaces its pkc what was
    // registered on the old one, also what was registered after it was created (issue #775).
    it("setSettings keeps what was registered on the server, and the server follows the registries of its new pkc", async () => {
        const { clientPKC } = await connectClient();
        const rpcClient = clientPKC.clients.pkcRpcClients[RPC_URL];
        const makeSort = (description: string) =>
            (() => ({
                sortName: "carried-sort",
                description,
                score: ({ comment }: { comment: { timestamp: number } }) => comment.timestamp
            })) as unknown as PageSortFileFactory;
        try {
            serverPKC.registerPageSorts({ pageSorts: { "carried-sort": makeSort("registered while running") } });
            await resolveWhenConditionIsTrue({
                toUpdate: rpcClient,
                predicate: async () => Boolean(rpcClient.settings?.pageSorts?.["carried-sort"]),
                eventName: "settingschange"
            });

            const currentOptions = rpcClient.settings!.pkcOptions;
            const userAgent = "test-agent-" + Date.now(); // a different option, or the server takes the call for a no-op
            await rpcClient.setSettings({
                pkcOptions: {
                    resolveAuthorNames: currentOptions.resolveAuthorNames,
                    validatePages: currentOptions.validatePages,
                    publishInterval: currentOptions.publishInterval,
                    updateInterval: currentOptions.updateInterval,
                    noData: currentOptions.noData,
                    httpRoutersOptions: currentOptions.httpRoutersOptions,
                    userAgent
                }
            });
            await resolveWhenConditionIsTrue({
                toUpdate: rpcClient,
                predicate: async () => rpcClient.settings?.pkcOptions?.userAgent === userAgent,
                eventName: "settingschange"
            });
            const newServerPKC = (rpcServer as unknown as { pkc: PKCType }).pkc;
            expect(newServerPKC, "the server runs on a new instance").to.not.equal(serverPKC);
            expect(newServerPKC.settings.pageSorts["carried-sort"]?.source).to.equal("registered");
            expect(newServerPKC.settings.pageSorts["custom-newest"]?.source).to.equal("registered");
            expect(rpcClient.settings!.pageSorts!["carried-sort"].description).to.equal("registered while running");

            const events: { names: string[] }[] = [];
            clientPKC.on("pagesortschange", (event) => events.push(event));
            serverPKC.registerPageSorts({ pageSorts: { "carried-sort": makeSort("on the instance that was replaced") } });
            newServerPKC.registerPageSorts({ pageSorts: { "carried-sort": makeSort("on the new instance") } });
            await resolveWhenConditionIsTrue({
                toUpdate: clientPKC,
                predicate: async () => events.length > 0,
                eventName: "pagesortschange"
            });
            expect(events, "the instance that was replaced is not followed any more").to.deep.equal([{ names: ["carried-sort"] }]);
            expect(rpcClient.settings!.pageSorts!["carried-sort"].description).to.equal("on the new instance");
        } finally {
            await clientPKC.destroy();
        }
    });

    // The options a client can send, as a UI that changes one of them sends them
    const optionsOfClient = (rpcClient: { settings?: PKCWsServerSettingsSerialized }, userAgent: string) => {
        const currentOptions = rpcClient.settings!.pkcOptions;
        return {
            resolveAuthorNames: currentOptions.resolveAuthorNames,
            validatePages: currentOptions.validatePages,
            publishInterval: currentOptions.publishInterval,
            updateInterval: currentOptions.updateInterval,
            noData: currentOptions.noData,
            httpRoutersOptions: currentOptions.httpRoutersOptions,
            userAgent
        };
    };

    it("a setSettings that repeats the options of the last one changes nothing, whatever is registered on the server", async () => {
        const { clientPKC } = await connectClient();
        const rpcClient = clientPKC.clients.pkcRpcClients[RPC_URL];
        const server = rpcServer as unknown as { pkc: PKCType };
        try {
            // Every option as the server listed it, with one changed: what a settings UI sends. Without the registries,
            // as a client that read its settings from a pkc created without them has it. The server's pkc may have
            // both keys all the same: a host can pass its packages through the options
            const { challenges: _challenges, pageSorts: _pageSorts, ...listedOptions } = rpcClient.settings!.pkcOptions;
            const pkcOptions = { ...listedOptions, userAgent: "test-agent-repeated-" + Date.now() };
            // the options as they arrived over the wire are wider than the input type
            const newSettings = { pkcOptions } as unknown as Parameters<typeof rpcClient.setSettings>[0];
            await rpcClient.setSettings(newSettings);
            const pkcAfterTheFirstCall = server.pkc;
            expect(pkcAfterTheFirstCall.parsedPKCOptions.userAgent).to.equal(pkcOptions.userAgent);
            await rpcClient.setSettings(newSettings);
            expect(server.pkc, "the same options must not replace the pkc, which restarts every community").to.equal(pkcAfterTheFirstCall);
        } finally {
            await clientPKC.destroy();
        }
    });

    it("what is registered or unregistered on the server while setSettings builds the new pkc is on the new pkc", async () => {
        const { clientPKC } = await connectClient();
        const rpcClient = clientPKC.clients.pkcRpcClients[RPC_URL];
        const server = rpcServer as unknown as {
            pkc: PKCType;
            _createPKCInstanceFromSetSettings: (newOptions: Record<string, unknown>) => Promise<PKCType>;
        };
        const makeSort = (sortName: string) =>
            (() => ({
                sortName,
                description: sortName,
                score: ({ comment }: { comment: { timestamp: number } }) => comment.timestamp
            })) as unknown as PageSortFileFactory;
        const createPKC = server._createPKCInstanceFromSetSettings;
        const oldPKC = server.pkc;
        oldPKC.registerPageSorts({ pageSorts: { "removed-during-the-wait": makeSort("removed-during-the-wait") } });
        try {
            server._createPKCInstanceFromSetSettings = async (newOptions) => {
                const newPKC = await createPKC(newOptions);
                // the old pkc is still the one the server runs, and a host (a package reload) changes its registries
                oldPKC.registerPageSorts({ pageSorts: { "added-during-the-wait": makeSort("added-during-the-wait") } });
                oldPKC.unregisterPageSorts({ names: ["removed-during-the-wait"] });
                return newPKC;
            };
            await rpcClient.setSettings({ pkcOptions: optionsOfClient(rpcClient, "test-agent-during-" + Date.now()) });
            expect(server.pkc, "the server runs on a new instance").to.not.equal(oldPKC);
            expect(server.pkc.settings.pageSorts["added-during-the-wait"]?.source).to.equal("registered");
            expect(server.pkc.settings.pageSorts).to.not.have.property("removed-during-the-wait");
            expect(server.pkc.settings.pageSorts["custom-newest"]?.source).to.equal("registered");
        } finally {
            server._createPKCInstanceFromSetSettings = createPKC;
            await clientPKC.destroy();
        }
    });
});
