// The fields a publication names its community with, on the wire and at runtime
type LoosePublicationRecord = {
    communityAddress?: string;
    communityPublicKey?: string;
    communityName?: string;
} & Record<string, unknown>;

export function getCommunityPublicKeyFromWire(pub?: LoosePublicationRecord): string | undefined {
    return typeof pub?.communityPublicKey === "string" ? pub.communityPublicKey : undefined;
}

export function getCommunityNameFromWire(pub?: LoosePublicationRecord): string | undefined {
    return typeof pub?.communityName === "string" ? pub.communityName : undefined;
}

/**
 * The address of the community a record belongs to: the runtime communityAddress when the record has one, else
 * communityName || communityPublicKey.
 */
export function getCommunityAddressFromRecord(pub?: LoosePublicationRecord): string | undefined {
    if (typeof pub?.communityAddress === "string") return pub.communityAddress;
    return getCommunityNameFromWire(pub) ?? getCommunityPublicKeyFromWire(pub);
}

/**
 * Build runtime community fields from a wire record.
 * Returns { communityAddress, communityPublicKey?, communityName? }.
 */
export function buildRuntimeCommunityFields({ publication }: { publication?: LoosePublicationRecord }): {
    communityAddress: string;
    communityPublicKey?: string;
    communityName?: string;
} {
    const communityPublicKey = getCommunityPublicKeyFromWire(publication);
    const communityName = getCommunityNameFromWire(publication);
    const communityAddress = communityName || communityPublicKey;
    if (!communityAddress) throw Error("Cannot derive communityAddress: no communityName or communityPublicKey found");
    return {
        communityAddress,
        ...(communityPublicKey ? { communityPublicKey } : undefined),
        ...(communityName ? { communityName } : undefined)
    };
}

/**
 * Extract communityPublicKey and communityName from a loaded community instance.
 * Called during publish() to fill wire fields before signing.
 */
export function normalizeCommunityInputFromCommunity({ communityInstance }: { communityInstance: { publicKey: string; name?: string } }): {
    communityPublicKey: string;
    communityName?: string;
} {
    return {
        communityPublicKey: communityInstance.publicKey,
        ...(communityInstance.name ? { communityName: communityInstance.name } : undefined)
    };
}
