import type { createHelia } from "helia";
import type { HeliaWithKuboRpcClientFunctions, HeliaWithLibp2pPubsub, IpnsPushChannelState } from "./types.js";
import type { unixfs } from "@helia/unixfs";
import { hideClassPrivateProps } from "../util.js";
import type { ipns } from "@helia/ipns";
import type { ParsedPKCOptions } from "../types.js";
import type { pubSubIPNSRouting } from "@helia/ipns";
import type { HeliaHostStorage } from "../runtime/node/helia-host/host-storage.js";
import type { TieredBlockstore } from "./tiered-blockstore.js";
import type { HostedTopics } from "./hosted-topics.js";

type Libp2pJsClientInit = {
    helia: HeliaWithLibp2pPubsub;
    heliaUnixfs: ReturnType<typeof unixfs>;
    heliaIpnsRouter: ReturnType<typeof ipns>;
    heliaWithKuboRpcClientFunctions: HeliaWithKuboRpcClientFunctions;
    libp2pJsClientsOptions: NonNullable<ParsedPKCOptions["libp2pJsClientsOptions"]>[number];
    mergedHeliaOptions: Parameters<typeof createHelia>[0]; // merged defaults with user input for helia and libp2p
    key: string;
    countOfUsesOfInstance: number;
    ipnsPushChannel: IpnsPushChannelState;
    host: Libp2pJsClientHost | undefined;
};

// What a node that can host communities has on top of a reader's (issue #708)
export type Libp2pJsClientHost = {
    storage: HeliaHostStorage;
    blockstore: TieredBlockstore;
    ipnsPubsubRouter: ReturnType<typeof pubSubIPNSRouting>;
    // The topics of the communities running on this node. Their blocks stay stored after a community stops, so those do not tell
    hostedTopics: HostedTopics;
    // Run when the node stops, before its storage closes: what hosts communities on it ends its timers and requests here
    onStop: (() => Promise<void>)[];
};

export class Libp2pJsClient {
    _helia: HeliaWithLibp2pPubsub;
    _heliaUnixfs: ReturnType<typeof unixfs>;
    _heliaIpnsRouter: ReturnType<typeof ipns>;
    heliaWithKuboRpcClientFunctions: HeliaWithKuboRpcClientFunctions;
    _libp2pJsClientsOptions: NonNullable<ParsedPKCOptions["libp2pJsClientsOptions"]>[number];
    _mergedHeliaOptions: Omit<NonNullable<Parameters<typeof createHelia>[0]>, "http"> | undefined; // merged defaults with user input for helia and libp2p
    key: Libp2pJsClientInit["key"];
    countOfUsesOfInstance: number;
    // Push-channel health state for IPNS resolution (issue #330); tests shrink its watchdog
    // window and inspect arrivals through this handle.
    _ipnsPushChannel: IpnsPushChannelState;
    // Set when the node can host communities: Node with a dataPath (issue #708)
    _host: Libp2pJsClientHost | undefined;

    /**
     * The running Helia node backing this libp2p-js client — the public, semver-covered way for
     * consumers that share the node (e.g. @bitsocial/pubsub-voting, bitsocial-seeder) to reach it,
     * instead of the private `_helia` field (issue #221).
     *
     * The returned node is guaranteed to carry, in addition to Helia's own surface:
     * - `libp2p.services.pubsub` — the gossipsub service registered at node construction
     * - `libp2p.services.fetch` — the `@libp2p/fetch` service registered at node construction
     * - `blockstore` — the node's block storage (bitswap-backed retrieval)
     * - `libp2p.contentRouting` — the delegated-routing aggregation over `httpRoutersOptions`
     *
     * A breaking change to what this accessor returns is a breaking pkc-js release.
     */
    get heliaNode(): HeliaWithLibp2pPubsub {
        return this._helia;
    }

    constructor(libp2pJsClientOptions: Libp2pJsClientInit) {
        this._helia = libp2pJsClientOptions.helia;
        this._heliaUnixfs = libp2pJsClientOptions.heliaUnixfs;
        this._heliaIpnsRouter = libp2pJsClientOptions.heliaIpnsRouter;
        this.heliaWithKuboRpcClientFunctions = libp2pJsClientOptions.heliaWithKuboRpcClientFunctions;
        this._libp2pJsClientsOptions = libp2pJsClientOptions.libp2pJsClientsOptions;
        this._mergedHeliaOptions = libp2pJsClientOptions.mergedHeliaOptions;
        this.key = libp2pJsClientOptions.key;
        this.countOfUsesOfInstance = libp2pJsClientOptions.countOfUsesOfInstance;
        this._ipnsPushChannel = libp2pJsClientOptions.ipnsPushChannel;
        this._host = libp2pJsClientOptions.host;

        hideClassPrivateProps(this);
    }
}
