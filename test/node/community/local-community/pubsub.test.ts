// Unit tests for src/runtime/node/community/local-community/pubsub.ts.
// The two helpers are thin wrappers over the kubo pubsub client; we stub
// _clientsManager and assert the early-return / topic-derivation behaviour.
// Real pubsub end-to-end behaviour is covered by the integration suite under
// test/node/community/.

import { describe, it, expect, vi, afterEach } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";

// Stub out the block-put/pin/provide stack so the tests below can assert WHICH topics get provided
// without faking the whole kubo API. Every other test in this file early-returns or throws before
// reaching it, so the stub is inert for them.
const { provideMock } = vi.hoisted(() => ({
    provideMock: vi.fn(async (_args: { pubsubTopic: string }): Promise<void> => undefined)
}));
vi.mock("../../../../dist/node/util.js", async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, retryKuboBlockPutPinAndProvidePubsubTopic: provideMock };
});

import {
    listenToIncomingRequests,
    providePubsubTopicRoutingCidsIfNeeded
} from "../../../../dist/node/runtime/node/community/local-community/pubsub.js";
import { ipnsNameToIpnsOverPubsubTopic } from "../../../../dist/node/util.js";
import PKC from "../../../../dist/node/index.js";
import path from "node:path";
import type { LocalCommunity } from "../../../../dist/node/runtime/node/community/local-community.js";

// Local-community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:pubsub" });

// The node's topic list is never read (issue #644): a subscription the community made is held until it unsubscribes,
// and the pubsub client brings a lost one back on its own. So the fake providers here have no pubsub.ls() at all, and a
// call to it would throw.
describe("pubsub: listenToIncomingRequests", () => {
    it("subscribes to the community pubsub topic when not already subscribed", async () => {
        const pubsubUnsubscribe = vi.fn().mockResolvedValue(undefined);
        const pubsubSubscribe = vi.fn().mockResolvedValue(undefined);
        const updateKuboRpcPubsubState = vi.fn();
        const handleChallengeExchange = (): undefined => undefined;

        const community = {
            _log: testLog,
            address: "community.bso",
            pubsubTopic: "pubsub-topic",
            handleChallengeExchange,
            _pkc: { publishInterval: 20_000 },
            _clientsManager: {
                getDefaultKuboPubsubClient: () => ({ _client: { pubsub: {} }, url: "http://localhost:5001" }),
                pubsubUnsubscribe,
                pubsubSubscribe,
                updateKuboRpcPubsubState
            }
        } as unknown as LocalCommunity;

        await listenToIncomingRequests(community);

        expect(pubsubUnsubscribe).toHaveBeenCalledWith("pubsub-topic", handleChallengeExchange);
        expect(pubsubSubscribe).toHaveBeenCalledWith("pubsub-topic", handleChallengeExchange);
        expect(updateKuboRpcPubsubState).toHaveBeenCalledWith("waiting-challenge-requests", "http://localhost:5001");
        expect(community._subscribedChallengePubsubTopic).to.equal("pubsub-topic");
    });

    it("does nothing on a cycle when the community already subscribed its topic", async () => {
        const pubsubUnsubscribe = vi.fn();
        const pubsubSubscribe = vi.fn();
        const getDefaultKuboPubsubClient = vi.fn(() => ({ _client: { pubsub: {} }, url: "http://localhost:5001" }));
        const community = {
            _log: testLog,
            address: "community.bso",
            pubsubTopic: "pubsub-topic",
            _subscribedChallengePubsubTopic: "pubsub-topic",
            handleChallengeExchange: (): undefined => undefined,
            _pkc: { publishInterval: 20_000 },
            _clientsManager: {
                getDefaultKuboPubsubClient,
                pubsubUnsubscribe,
                pubsubSubscribe,
                updateKuboRpcPubsubState: vi.fn()
            }
        } as unknown as LocalCommunity;

        for (let cycle = 0; cycle < 3; cycle++) await listenToIncomingRequests(community);

        expect(pubsubUnsubscribe).not.toHaveBeenCalled();
        expect(pubsubSubscribe).not.toHaveBeenCalled();
        expect(getDefaultKuboPubsubClient).not.toHaveBeenCalled();
    });

    it("subscribes once over several cycles", async () => {
        const pubsubSubscribe = vi.fn().mockResolvedValue(undefined);
        const community = {
            _log: testLog,
            address: "community.bso",
            pubsubTopic: "pubsub-topic",
            handleChallengeExchange: (): undefined => undefined,
            _pkc: { publishInterval: 20_000 },
            _clientsManager: {
                getDefaultKuboPubsubClient: () => ({ _client: { pubsub: {} }, url: "http://localhost:5001" }),
                pubsubUnsubscribe: vi.fn().mockResolvedValue(undefined),
                pubsubSubscribe,
                updateKuboRpcPubsubState: vi.fn()
            }
        } as unknown as LocalCommunity;

        for (let cycle = 0; cycle < 3; cycle++) await listenToIncomingRequests(community);

        expect(pubsubSubscribe).toHaveBeenCalledTimes(1);
    });

    it("does not count a subscribe that failed as made, and tries again on the next cycle", async () => {
        const pubsubSubscribe = vi.fn().mockRejectedValueOnce(new Error("the node refused")).mockResolvedValue(undefined);
        const community = {
            _log: testLog,
            address: "community.bso",
            pubsubTopic: "pubsub-topic",
            handleChallengeExchange: (): undefined => undefined,
            _pkc: { publishInterval: 20_000 },
            _clientsManager: {
                getDefaultKuboPubsubClient: () => ({ _client: { pubsub: {} }, url: "http://localhost:5001" }),
                pubsubUnsubscribe: vi.fn().mockResolvedValue(undefined),
                pubsubSubscribe,
                updateKuboRpcPubsubState: vi.fn()
            }
        } as unknown as LocalCommunity;

        await expect(listenToIncomingRequests(community)).rejects.toThrow("the node refused");
        expect(community._subscribedChallengePubsubTopic).to.equal(undefined);
        await listenToIncomingRequests(community);

        expect(pubsubSubscribe).toHaveBeenCalledTimes(2);
        expect(community._subscribedChallengePubsubTopic).to.equal("pubsub-topic");
    });

    // Since issue #229 the fallback is the signer address, never community.address: an absent topic
    // on the wire means the challenge exchange is disabled, so the address must not stand in for one.
    it("falls back to the signer address when pubsubTopic is unset", async () => {
        const pubsubSubscribe = vi.fn();
        const community = {
            _log: testLog,
            address: "fallback.bso",
            pubsubTopic: undefined,
            signer: { address: "signer-address" },
            handleChallengeExchange: (): undefined => undefined,
            _pkc: { publishInterval: 20_000 },
            _clientsManager: {
                getDefaultKuboPubsubClient: () => ({ _client: { pubsub: {} }, url: "http://localhost:5001" }),
                pubsubUnsubscribe: vi.fn(),
                pubsubSubscribe,
                updateKuboRpcPubsubState: vi.fn()
            }
        } as unknown as LocalCommunity;

        await listenToIncomingRequests(community);

        expect(pubsubSubscribe).toHaveBeenCalledWith("signer-address", expect.any(Function));
    });

    it("does not subscribe when settings.disablePubsubChallengeExchange is on", async () => {
        const pubsubSubscribe = vi.fn();
        const pubsubUnsubscribe = vi.fn();
        const community = {
            _log: testLog,
            address: "readonly.bso",
            pubsubTopic: "pubsub-topic",
            signer: { address: "signer-address" },
            settings: { disablePubsubChallengeExchange: true },
            handleChallengeExchange: (): undefined => undefined,
            _pkc: { publishInterval: 20_000 },
            _clientsManager: {
                // the disabled path takes the tolerant getter, since a node hosting only read-only
                // communities may have no pubsub provider configured at all
                getDefaultKuboPubsubClientIfAny: () => ({ _client: { pubsub: {} }, url: "http://localhost:5001" }),
                pubsubUnsubscribe,
                pubsubSubscribe,
                updateKuboRpcPubsubState: vi.fn()
            }
        } as unknown as LocalCommunity;

        await listenToIncomingRequests(community);

        expect(pubsubSubscribe).not.toHaveBeenCalled();
        expect(pubsubUnsubscribe).not.toHaveBeenCalled();
    });

    it("returns without touching pubsub when the exchange is disabled and no provider is configured", async () => {
        const pubsubSubscribe = vi.fn();
        const pubsubUnsubscribe = vi.fn();
        const community = {
            _log: testLog,
            address: "readonly.bso",
            pubsubTopic: "pubsub-topic",
            signer: { address: "signer-address" },
            settings: { disablePubsubChallengeExchange: true },
            handleChallengeExchange: (): undefined => undefined,
            _pkc: { publishInterval: 20_000 },
            _clientsManager: {
                getDefaultKuboPubsubClientIfAny: (): undefined => undefined,
                getDefaultKuboPubsubClient: (): never => {
                    throw new Error("the disabled path must not demand a pubsub provider");
                },
                pubsubUnsubscribe,
                pubsubSubscribe,
                updateKuboRpcPubsubState: vi.fn()
            }
        } as unknown as LocalCommunity;

        await listenToIncomingRequests(community);

        expect(pubsubSubscribe).not.toHaveBeenCalled();
        expect(pubsubUnsubscribe).not.toHaveBeenCalled();
    });

    // pubsubTopic can change while the community is started. kubo is shared with every other community
    // on the node, so the topic we joined last is the only one we may drop.
    it("drops the previously joined topic when pubsubTopic changes", async () => {
        const pubsubSubscribe = vi.fn();
        const pubsubUnsubscribe = vi.fn();
        const handleChallengeExchange = (): undefined => undefined;
        const community = {
            _log: testLog,
            address: "changed.bso",
            pubsubTopic: "new-topic",
            signer: { address: "signer-address" },
            settings: {},
            _subscribedChallengePubsubTopic: "old-topic",
            handleChallengeExchange,
            _pkc: { publishInterval: 20_000 },
            _clientsManager: {
                getDefaultKuboPubsubClient: () => ({ _client: { pubsub: {} }, url: "http://localhost:5001" }),
                pubsubUnsubscribe,
                pubsubSubscribe,
                updateKuboRpcPubsubState: vi.fn()
            }
        } as unknown as LocalCommunity;

        await listenToIncomingRequests(community);

        expect(pubsubUnsubscribe).toHaveBeenCalledWith("old-topic", handleChallengeExchange);
        expect(pubsubSubscribe).toHaveBeenCalledWith("new-topic", handleChallengeExchange);
        expect(community._subscribedChallengePubsubTopic).to.equal("new-topic");
    });

    it("unsubscribes when the setting is toggled on while the topic is still joined", async () => {
        const pubsubSubscribe = vi.fn();
        const pubsubUnsubscribe = vi.fn();
        const handleChallengeExchange = (): undefined => undefined;
        const community = {
            _log: testLog,
            address: "readonly.bso",
            pubsubTopic: "pubsub-topic",
            signer: { address: "signer-address" },
            settings: { disablePubsubChallengeExchange: true },
            _subscribedChallengePubsubTopic: "pubsub-topic",
            handleChallengeExchange,
            _pkc: { publishInterval: 20_000 },
            _clientsManager: {
                getDefaultKuboPubsubClientIfAny: () => ({ _client: { pubsub: {} }, url: "http://localhost:5001" }),
                pubsubUnsubscribe,
                pubsubSubscribe,
                updateKuboRpcPubsubState: vi.fn()
            }
        } as unknown as LocalCommunity;

        await listenToIncomingRequests(community);

        expect(pubsubUnsubscribe).toHaveBeenCalledWith("pubsub-topic", handleChallengeExchange);
        expect(pubsubSubscribe).not.toHaveBeenCalled();
        expect(community._subscribedChallengePubsubTopic).to.equal(undefined);
    });
});

describe("pubsub: providePubsubTopicRoutingCidsIfNeeded", () => {
    it("early-returns when the last provide happened within the reprovide interval", async () => {
        const getDefaultKuboRpcClient = vi.fn();
        const community = {
            _log: testLog,
            address: "community.bso",
            pubsubTopic: "topic",
            ipnsPubsubTopic: "ipns-topic",
            // 1 ms ago -> well within the 6h reprovide window
            _lastPubsubTopicRoutingProvideAt: Date.now() - 1,
            _clientsManager: { getDefaultKuboRpcClient }
        } as unknown as LocalCommunity;

        await providePubsubTopicRoutingCidsIfNeeded(community);

        expect(getDefaultKuboRpcClient).not.toHaveBeenCalled();
    });

    it("early-returns when there are no topics to provide", async () => {
        const getDefaultKuboRpcClient = vi.fn();
        // challengeExchangePubsubTopic returns `pubsubTopic || signer.address`, so both must be falsy
        // (and ipnsPubsubTopic undefined) for topics.length to be 0.
        const community = {
            _log: testLog,
            address: undefined,
            pubsubTopic: undefined,
            signer: undefined,
            ipnsPubsubTopic: undefined,
            _lastPubsubTopicRoutingProvideAt: undefined,
            _clientsManager: { getDefaultKuboRpcClient }
        } as unknown as LocalCommunity;

        await providePubsubTopicRoutingCidsIfNeeded(community);
        expect(getDefaultKuboRpcClient).not.toHaveBeenCalled();
    });

    // The challenge topic is the only thing settings.disablePubsubChallengeExchange takes off the
    // network (issue #229). The IPNS-over-pubsub topic is a separate derivation and must keep being
    // advertised, otherwise disabling the exchange would quietly degrade record replication too.
    it("provides only the IPNS topic when the challenge exchange is disabled", async () => {
        provideMock.mockClear();
        const community = {
            _log: testLog,
            address: "readonly.bso",
            pubsubTopic: "custom-topic",
            signer: { address: "signer-address" },
            settings: { disablePubsubChallengeExchange: true },
            ipnsPubsubTopic: "ipns-topic",
            _lastPubsubTopicRoutingProvideAt: undefined,
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: {} }) }
        } as unknown as LocalCommunity;

        await providePubsubTopicRoutingCidsIfNeeded(community);

        expect(provideMock.mock.calls.map((call) => call[0].pubsubTopic)).to.deep.equal(["ipns-topic"]);
    });

    it("provides both the challenge topic and the IPNS topic when the exchange is enabled", async () => {
        provideMock.mockClear();
        const community = {
            _log: testLog,
            address: "enabled.bso",
            pubsubTopic: "custom-topic",
            signer: { address: "signer-address" },
            settings: {},
            ipnsPubsubTopic: "ipns-topic",
            _lastPubsubTopicRoutingProvideAt: undefined,
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: {} }) }
        } as unknown as LocalCommunity;

        await providePubsubTopicRoutingCidsIfNeeded(community);

        expect(provideMock.mock.calls.map((call) => call[0].pubsubTopic)).to.deep.equal(["custom-topic", "ipns-topic"]);
    });

    // A delegated community's ipnsPubsubTopic is its minter's (LocalCommunity._updateIpnsPubsubPropsIfNeeded),
    // but a reader resolves the anchor first and asks the HTTP routers for the providers of the anchor's
    // topic. Without this announce only kubo's pubsub discovery advertised it, hours after a start.
    it("also provides the anchor's IPNS topic on a delegated community", async () => {
        provideMock.mockClear();
        const anchorAddress = "12D3KooWAzgXhFw3psMT4Bb7iegBSnGhpmKWK51X6qS7af3zyFB8";
        const minterAddress = "12D3KooWMMpuKv18hrPv2W5YLXmgXmJwYhb18St6a1LUb8bu3wsM";
        const community = {
            _log: testLog,
            address: anchorAddress,
            pubsubTopic: minterAddress,
            signer: { address: minterAddress },
            anchor: { publicKey: anchorAddress },
            settings: {},
            ipnsPubsubTopic: ipnsNameToIpnsOverPubsubTopic(minterAddress),
            _lastPubsubTopicRoutingProvideAt: undefined,
            _clientsManager: { getDefaultKuboRpcClient: () => ({ _client: {} }) }
        } as unknown as LocalCommunity;

        await providePubsubTopicRoutingCidsIfNeeded(community, true);

        expect(provideMock.mock.calls.map((call) => call[0].pubsubTopic)).to.deep.equal([
            minterAddress,
            ipnsNameToIpnsOverPubsubTopic(minterAddress),
            ipnsNameToIpnsOverPubsubTopic(anchorAddress)
        ]);
    });

    it("forces a provide when force=true, bypassing the throttle", async () => {
        // Throw from getDefaultKuboRpcClient so we don't need to fake the entire kubo
        // block-put/provide stack. Reaching this throw proves the throttle was bypassed —
        // a throttled call would early-return before touching _clientsManager.
        const getClient = vi.fn().mockImplementation(() => {
            throw new Error("reached kubo client");
        });
        const community = {
            _log: testLog,
            address: "force.bso",
            pubsubTopic: "force-topic",
            ipnsPubsubTopic: undefined,
            _lastPubsubTopicRoutingProvideAt: Date.now(),
            _clientsManager: { getDefaultKuboRpcClient: getClient }
        } as unknown as LocalCommunity;

        await expect(providePubsubTopicRoutingCidsIfNeeded(community, true)).rejects.toThrow("reached kubo client");
        expect(getClient).toHaveBeenCalled();
    });
});
