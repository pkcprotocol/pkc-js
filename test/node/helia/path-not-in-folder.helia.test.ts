import { afterAll, beforeAll, expect, it } from "vitest";
import PKC from "../../../dist/node/index.js";
import { describeSkipIfRpc } from "../../helpers/conditional-tests.js";
import type { PKC as PKCType } from "../../../dist/node/pkc/pkc.js";
import type { PKCError } from "../../../dist/node/pkc-error.js";

// Issue #712: a post that is not in a postUpdates bucket yet (it missed the cycle that was running when it arrived)
// must read as "not in this folder", which the comment waits out quietly, not as a failure to load. Kubo says so with
// `no link named ...`; @helia/unixfs says it with a NotFoundError `No link "..." found under ...`, which was not
// recognized, so on every libp2p-js reader the comment ended its lookup with
// ERR_FAILED_TO_FETCH_COMMENT_UPDATE_FROM_ALL_POST_UPDATES_RANGES and emitted it as an error.
//
// Skipped under RPC: this reads the PKC's own libp2p-js node, which an RPC client does not have.
describeSkipIfRpc("A path that is not in its folder, on a libp2p-js node (issue #712)", () => {
    let pkc: PKCType;
    let folderCid: string;

    beforeAll(async () => {
        pkc = await PKC({
            kuboRpcClientsOptions: [],
            pubsubKuboRpcClientsOptions: [],
            libp2pJsClientsOptions: [{ key: `path-not-in-folder-${Math.random()}` }],
            // Never asked: the folder's blocks are all in the node's own blockstore
            httpRoutersOptions: ["http://127.0.0.1:1"],
            dataPath: undefined
        });
        const client = Object.values(pkc.clients.libp2pJsClients)[0];
        const unixfs = client._heliaUnixfs;
        const update = await unixfs.addBytes(new TextEncoder().encode("{}"));
        const postFolder = await unixfs.cp(update, await unixfs.addDirectory(), "update");
        // A bucket holding one post's folder
        folderCid = (await unixfs.cp(postFolder, await unixfs.addDirectory(), "QmPresentPost")).toString();
    });

    afterAll(async () => {
        await pkc?.destroy();
    });

    it("resolving a post the bucket does not hold throws ERR_IPFS_PATH_NOT_IN_FOLDER", async () => {
        const resolving = pkc._clientsManager._resolveIpfsPathToCid({
            root: folderCid,
            path: "QmAbsentPost/update",
            timeoutMs: 10_000,
            log: pkc._log
        });
        await expect(resolving).rejects.toMatchObject({ code: "ERR_IPFS_PATH_NOT_IN_FOLDER" } satisfies Partial<PKCError>);
    });

    it("resolving a post the bucket holds still returns its cid", async () => {
        const cid = await pkc._clientsManager._resolveIpfsPathToCid({
            root: folderCid,
            path: "QmPresentPost/update",
            timeoutMs: 10_000,
            log: pkc._log
        });
        expect(cid).toBeTypeOf("string");
    });
});
