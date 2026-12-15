import type { LocalCommunity } from "../local-community.js";
import { kuboCommunityIpfsBackend } from "./kubo-backend.js";
import { heliaCommunityIpfsBackend } from "./helia-backend.js";
import type { CommunityIpfsBackend } from "./types.js";

export type { CommunityIpfsBackend } from "./types.js";

// The backend that hosts this community's content (issue #708): Kubo when the PKC has a kubo RPC client, else the PKC's
// own libp2p-js (Helia) node. A PKC cannot have both (pkc.ts refuses kuboRpcClientsOptions with libp2pJsClientsOptions).
export function getCommunityIpfsBackend(community: LocalCommunity): CommunityIpfsBackend {
    const clients = community._pkc?.clients;
    const onlyLibp2pJs =
        clients !== undefined &&
        Object.keys(clients.kuboRpcClients ?? {}).length === 0 &&
        Object.keys(clients.libp2pJsClients ?? {}).length > 0;
    return onlyLibp2pJs ? heliaCommunityIpfsBackend : kuboCommunityIpfsBackend;
}
