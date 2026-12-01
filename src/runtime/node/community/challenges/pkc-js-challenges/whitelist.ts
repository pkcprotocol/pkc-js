import type {
    ChallengeFileInput,
    ChallengeInput,
    ChallengeResultInput,
    GetChallengeArgsInput,
    CommunityChallengeSetting
} from "../../../../../community/types.js";
import { derivePublicationFromChallengeRequest } from "../../../../../util.js";
import { getCommunityAddressFromRecord } from "../../../../../publications/publication-community.js";
import { validateAddressListOptions } from "./address-list-validation.js";
import { createAuthorIdentityMatcher } from "../../local-community/author-identity.js";

const optionInputs = <NonNullable<ChallengeFileInput["optionInputs"]>>[
    {
        option: "addresses",
        label: "Addresses",
        default: "",
        description: "Comma separated list of author addresses to be whitelisted.",
        placeholder: `address1.bso,address2.bso,address3.bso`
    },
    {
        option: "urls",
        label: "URLs",
        default: "",
        description: "Comma separated list of URLs to fetch whitelists from (JSON arrays of addresses)",
        placeholder: `https://example.com/file.json,https://github.com/whitelist.json`
    },
    {
        option: "error",
        label: "Error",
        default: `You're not whitelisted.`,
        description: "The error to display to the author.",
        placeholder: `You're not whitelisted.`
    }
];

const type: ChallengeInput["type"] = "text/plain";

const description = "Whitelist author addresses.";

class UrlsAddressesSet {
    private communities: {
        [communityAddress: string]: {
            urlsString: string | undefined;
            urls: string[];
            urlsSets: { [url: string]: Set<string> };
            setUrlsPromise?: Promise<void>;
        };
    } = {};

    constructor() {
        // refetch all urls in the background every 5min
        setInterval(() => this.refetchAndUpdateAllUrlsSets(), 1000 * 60 * 5).unref?.();
    }

    // Every address listed by the fetched urls for this community; the identity matcher decides whether
    // any of them (key-derived address or domain) refers to the publication's signer.
    async getAddresses(communityAddress?: string, urlsString?: string): Promise<Set<string>> {
        const addresses = new Set<string>();
        if (!communityAddress || !urlsString) return addresses;
        // update urls on first run, wait for 10s max
        await this.setUrls(communityAddress, urlsString);
        const community = this.communities[communityAddress];
        for (const url of community.urls) for (const address of community.urlsSets[url] || []) addresses.add(address);
        return addresses;
    }

    private async setUrls(communityAddress: string, urlsString: string): Promise<void> {
        let community = this.communities[communityAddress];
        if (community && urlsString === community.urlsString) {
            return community.setUrlsPromise;
        }
        this.communities[communityAddress] = {
            urlsString,
            urls:
                urlsString
                    ?.split(",")
                    .map((u) => u.trim())
                    .filter(Boolean) || [],
            urlsSets: {}
        };
        // try fetching urls before resolving
        this.communities[communityAddress].setUrlsPromise = Promise.race([
            Promise.all(this.communities[communityAddress].urls.map((url) => this.fetchAndUpdateUrlSet(url, [communityAddress]))).then(
                () => {}
            ),
            // make sure to resolve after max 10s, or the initial urlsAddressesSet.has() could take infinite time
            new Promise<void>((resolve) => setTimeout(resolve, 10000))
        ]);
        return this.communities[communityAddress].setUrlsPromise;
    }

    private async fetchAndUpdateUrlSet(url: string, communityAddresses: string[]): Promise<void> {
        try {
            const addresses: string[] = await fetch(url).then((res) => res.json() as Promise<string[]>);
            for (const communityAddress of communityAddresses) {
                this.communities[communityAddress].urlsSets[url] = new Set(addresses);
            }
        } catch {}
    }

    private refetchAndUpdateAllUrlsSets(): void {
        const urlToCommunityAddresses: { [url: string]: string[] } = {};
        for (const [communityAddress, community] of Object.entries(this.communities)) {
            for (const url of community.urls) {
                if (!urlToCommunityAddresses[url]) {
                    urlToCommunityAddresses[url] = [];
                }
                urlToCommunityAddresses[url].push(communityAddress);
            }
        }
        for (const [url, communityAddresses] of Object.entries(urlToCommunityAddresses)) {
            this.fetchAndUpdateUrlSet(url, communityAddresses);
        }
    }
}
const urlsAddressesSet = new UrlsAddressesSet();

const getChallenge = async ({
    challengeSettings,
    challengeRequestMessage,
    community,
    authorIdentityMatcher
}: GetChallengeArgsInput & { challengeSettings: CommunityChallengeSetting }): Promise<ChallengeResultInput> => {
    // add a custom error message to display to the author
    const error = challengeSettings?.options?.error;
    const addresses = challengeSettings?.options?.addresses
        ?.split(",")
        .map((u) => u.trim())
        .filter(Boolean);
    const addressesSet = new Set(addresses);

    const publication = derivePublicationFromChallengeRequest(challengeRequestMessage);
    // Match on the signer, not on the publisher-controlled author.address: a listed domain only counts when the
    // publication is signed by the key that domain resolves to (issue #267)
    // Shared across the whole challenge request when core supplies it, so the author's domain is resolved once.
    const identityMatcher = authorIdentityMatcher ?? createAuthorIdentityMatcher({ community, publication });
    const directMatch = await identityMatcher.matchesAnyIdentity(addressesSet);
    const urlMatch = directMatch.matched
        ? directMatch
        : await identityMatcher.matchesAnyIdentity(
              await urlsAddressesSet.getAddresses(
                  getCommunityAddressFromRecord(publication as unknown as Record<string, unknown>),
                  challengeSettings?.options?.urls
              )
          );
    if (!urlMatch.matched) {
        // A whitelisted domain the node could not resolve denies the author something the owner granted them.
        // Say so, instead of letting them read "you're not whitelisted" and conclude they were removed (#353).
        const nameFailure = directMatch.nameFailure ?? urlMatch.nameFailure;
        if (nameFailure) return { success: false, error: nameFailure.reason, reason: nameFailure.reason };
        return {
            success: false,
            error: error || `You're not whitelisted.`
        };
    }

    return {
        success: true
    };
};

function ChallengeFileFactory({ challengeSettings }: { challengeSettings: CommunityChallengeSetting }): ChallengeFileInput {
    // The hooks take no challengeSettings of their own (issue #650): each reads this entry through the closure,
    // so an exchange keeps the entry it was loaded with even if settings.challenges is edited meanwhile.
    return {
        getChallenge: (args) => getChallenge({ ...args, challengeSettings }),
        optionInputs,
        type,
        description,
        validateChallengeSettings: () => validateAddressListOptions({ challengeSettings })
    };
}

export default ChallengeFileFactory;
