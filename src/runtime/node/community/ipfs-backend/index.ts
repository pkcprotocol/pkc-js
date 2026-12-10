import type { LocalCommunity } from "../local-community.js";
import { kuboCommunityIpfsBackend } from "./kubo-backend.js";
import { heliaCommunityIpfsBackend } from "./helia-backend.js";
import type { CommunityIpfsBackend } from "./types.js";

export type { CommunityIpfsBackend } from "./types.js";

// The backend that hosts this community's content (issue #708): Kubo when the PKC has a kubo RPC client, else the PKC's
// own libp2p-js (Helia) node. A PKC cannot have both (pkc.ts refuses kuboRpcClientsOptions with libp2pJsClientsOptions).
export function getCommunityIpfsBackend(community: LocalCommunity): CommunityIpfsBackend {
    return Object.keys(community._pkc.clients.kuboRpcClients).length > 0 ? kuboCommunityIpfsBackend : heliaCommunityIpfsBackend;
}
