import type { LocalCommunity } from "../local-community.js";
import { kuboCommunityIpfsBackend } from "./kubo-backend.js";
import type { CommunityIpfsBackend } from "./types.js";

export type { CommunityIpfsBackend } from "./types.js";

// The backend that hosts this community's content (issue #708). Only Kubo for now.
export function getCommunityIpfsBackend(community: LocalCommunity): CommunityIpfsBackend {
    void community;
    return kuboCommunityIpfsBackend;
}
