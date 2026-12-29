import { describe, it, expect, vi } from "vitest";
import Logger from "@pkcprotocol/pkc-logger";
import { CID } from "multiformats/cid";
import { BLOCK_RM_TIMEOUT_MS, removeBlocksFromKuboNode } from "../../../dist/node/util.js";

const log = Logger({ namespace: "pkc-js:test:remove-blocks-from-kubo-node" });

const cidA = "QmYHzA8euDgUpNy3fh7JRwpPwt6jCgF35YTutYkyGGyr8f";
const cidB = "QmQ6vriWBeaYQDBHdFVjeXi9WjdCiKxzvXPTsBowYdBQAj";

type BlockClient = Parameters<typeof removeBlocksFromKuboNode>[0]["ipfsClient"];
type BlockRm = BlockClient["block"]["rm"];
type BlockRmResult = { cid: CID; error?: Error };

// A kubo client whose block.rm yields what each call of `attempts` gives, or throws it
const makeClient = (attempts: Array<BlockRmResult[] | Error>) => {
    let call = 0;
    const rm = vi.fn((..._args: Parameters<BlockRm>) => {
        const attempt = attempts[Math.min(call++, attempts.length - 1)];
        return (async function* () {
            if (attempt instanceof Error) throw attempt;
            yield* attempt;
        })();
    });
    return { rm, ipfsClient: { block: { rm } } as unknown as BlockClient };
};

// block.rm needs kubo's GC lock, which it gets once no upload is in progress on the node. kubo ends the wait
// when the `timeout` it was sent runs out; without one the only bound was the hour every request of the client
// has, and the publish cycle awaits this call (issue #748).
describe("removeBlocksFromKuboNode", () => {
    it("sends kubo a timeout, and what the caller passes with it", async () => {
        const { rm, ipfsClient } = makeClient([[{ cid: CID.parse(cidA) }]]);

        const removed = await removeBlocksFromKuboNode({ ipfsClient, log, cids: [cidA], options: { force: true } });

        expect(removed).to.deep.equal([cidA]);
        expect(rm.mock.calls[0][1]).to.deep.equal({ timeout: BLOCK_RM_TIMEOUT_MS, force: true });
    });

    it("lets the caller choose another timeout", async () => {
        const { rm, ipfsClient } = makeClient([[{ cid: CID.parse(cidA) }]]);

        await removeBlocksFromKuboNode({ ipfsClient, log, cids: [cidA], options: { timeout: 5 } });

        expect(rm.mock.calls[0][1]).to.deep.equal({ timeout: 5 });
    });

    it("does not try again at once when kubo timed out", async () => {
        const timedOut = Object.assign(new Error("request timed out"), { name: "TimeoutError" });
        const { rm, ipfsClient } = makeClient([timedOut]);

        await expect(removeBlocksFromKuboNode({ ipfsClient, log, cids: [cidA] })).rejects.toBe(timedOut);

        expect(rm).toHaveBeenCalledTimes(1);
    });

    it("tries again after another failure", async () => {
        const { rm, ipfsClient } = makeClient([new Error("fetch failed"), [{ cid: CID.parse(cidA) }]]);

        const removed = await removeBlocksFromKuboNode({ ipfsClient, log, cids: [cidA], inputNumOfRetries: 1 });

        expect(removed).to.deep.equal([cidA]);
        expect(rm).toHaveBeenCalledTimes(2);
    });

    // kubo answers 200 and reports per block. A block it gave up on is still there, so it must stay with the
    // caller for the next try; a block kubo refused for another reason (it is pinned) is reported as before.
    it("does not report a block as removed when kubo gave up waiting for it", async () => {
        const { ipfsClient } = makeClient([
            [
                { cid: CID.parse(cidA) },
                { cid: CID.parse(cidB), error: new Error("gave up waiting for writes in progress: context deadline exceeded") }
            ]
        ]);

        const removed = await removeBlocksFromKuboNode({ ipfsClient, log, cids: [cidA, cidB] });

        expect(removed).to.deep.equal([cidA]);
    });

    it("reports a block kubo refused for another reason as before", async () => {
        const { ipfsClient } = makeClient([[{ cid: CID.parse(cidA), error: new Error("pinned: recursive") }]]);

        const removed = await removeBlocksFromKuboNode({ ipfsClient, log, cids: [cidA] });

        expect(removed).to.deep.equal([cidA]);
    });
});
