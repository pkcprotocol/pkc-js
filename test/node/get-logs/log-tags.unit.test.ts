import { describe, it, expect } from "vitest";
import { createLogger } from "@pkcprotocol/pkc-logger";
import { challengeExchangeLogTags } from "../../../dist/node/runtime/node/community/local-community/exchange-log.js";
import type { PublicationFromDecryptedChallengeRequest } from "../../../dist/node/pubsub-messages/types.js";

// pkc-logger throws on a tag whose value is an empty string. The exchange's tags are read from a request before it is
// validated, and the loose inbound schemas accept an empty string in those fields, so an empty value must be left off
// the record: a throw here would end the exchange without the failed verification its author is owed (issue #539).
describe("challengeExchangeLogTags (#539)", () => {
    const publication = (overrides: Record<string, unknown>) =>
        ({
            signature: { type: "ed25519", signature: "sig", publicKey: "key", signedPropertyNames: [] },
            ...overrides
        }) as unknown as PublicationFromDecryptedChallengeRequest;

    it("leaves an empty commentCid, signature or author key off the record, so the logger accepts it", () => {
        const root = createLogger({ namespace: "pkc-js" });
        const cases = [
            publication({ commentCid: "" }),
            publication({ signature: { type: "ed25519", signature: "", publicKey: "", signedPropertyNames: [] } })
        ];
        for (const request of cases) {
            const tags = challengeExchangeLogTags({ publication: request });
            expect(Object.values(tags).includes("")).to.equal(false);
            expect(() => root.child({ namespace: "challenge-exchange", tags })).not.to.throw();
        }
    });

    it("keeps a non-empty commentCid and adds the cid", () => {
        expect(challengeExchangeLogTags({ publication: publication({ commentCid: "QmTarget" }), cid: "QmStored" })).to.deep.equal({
            signature: "sig",
            authorPublicKey: "key",
            commentCid: "QmTarget",
            cid: "QmStored"
        });
    });
});
