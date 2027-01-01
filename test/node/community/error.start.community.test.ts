import { beforeAll, afterAll, vi } from "vitest";
import {
    mockPKC,
    createSubWithNoChallenge,
    resolveWhenConditionIsTrue,
    publishRandomPost,
    mockPKCNoDataPathWithOnlyKuboClient
} from "../../../dist/node/test/test-util.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";

import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { LocalCommunity } from "../../../dist/node/runtime/node/community/local-community.js";
import type { RpcLocalCommunity } from "../../../dist/node/community/rpc-local-community.js";
import type { PKCError } from "../../../dist/node/pkc-error.js";
import { getCommunityIpfsBackend } from "../../../dist/node/runtime/node/community/ipfs-backend/index.js";

describeSkipIfRpc(`Local community emits errors properly in the publish loop`, async () => {
    let pkc: PKCType;
    beforeAll(async () => {
        pkc = await mockPKC();
    });

    afterAll(async () => {
        await pkc.destroy();
    });

    it(`community.start() emits errors and recovers if the sync loop crashes once`, async () => {
        const community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        const errors: PKCError[] = [];
        community.on("error", (err: PKCError | Error) => {
            errors.push(err as PKCError);
        });
        community._listenToIncomingRequests = async () => {
            throw Error("Failed to load community from db");
        };
        try {
            await publishRandomPost({ communityAddress: community.address, pkc: pkc });
        } catch {}
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => errors.length >= 3, eventName: "error" });

        await community.delete();

        expect(errors.length).to.be.greaterThan(0);
        for (const error of errors) {
            expect(error.message).to.equal("Failed to load community from db");
        }
    });

    it(`community.start() emits errors if its IPFS host fails to write the postUpdates`, async () => {
        const community = (await createSubWithNoChallenge({}, pkc)) as LocalCommunity;
        await community.start();
        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => typeof community.updatedAt === "number" });
        const errors: PKCError[] = [];
        community.on("error", (err: PKCError | Error) => {
            errors.push(err as PKCError);
        });

        const backend = getCommunityIpfsBackend(community);

        const failingWrite = vi.spyOn(backend, "writePostUpdatesBucket");
        failingWrite.mockRejectedValue(Error("Failed to copy a file"));
        await publishRandomPost({ communityAddress: community.address, pkc: pkc });

        await resolveWhenConditionIsTrue({ toUpdate: community, predicate: async () => errors.length === 3, eventName: "error" });

        await community.delete();
        failingWrite.mockRestore();
        expect(errors.length).to.be.greaterThan(0);

        for (const error of errors) {
            expect(error.message).to.equal("Failed to copy a file");
        }
    });
});
