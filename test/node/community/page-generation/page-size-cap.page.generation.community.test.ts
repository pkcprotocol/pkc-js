import { createFakeUnpinQueue } from "../../../helpers/fake-unpin-queue.js";
import { describeSkipIfRpc } from "../../../helpers/conditional-tests.js";
import Logger from "@pkcprotocol/pkc-logger";
import { it } from "vitest";
import { PageGenerator } from "../../../../dist/node/runtime/node/community/page-generator.js";

import type { PageIpfs } from "../../../../dist/node/pages/types.js";

// Local-community helpers log through community._log (issue #493); fakes get the process-default root
const testLog = Logger({ namespace: "pkc-js:test:page-size-cap" });

// Issue #360: page n of a sort was capped at 2^(n-1) MiB with no upper bound, and each page is built as one string,
// so a sort holding more than ~1.5 GiB of entries needed a page longer than V8's string limit and generation threw
// `RangeError: Invalid string length`. Pages now stop doubling at 32 MiB. Every entry here is the same 64 KiB
// string, so the sort is ~1.6 GiB of entries while the test holds only one page's join in memory at a time.

type PageComment = PageIpfs["comments"][number];

const ENTRY_BYTES = 64 * 1024;
const ENTRY_COUNT = 26_000; // ~1.6 GiB of entries: past the ~1.5 GiB where the uncapped page 11 crosses the string limit
const ENTRY_JSON = JSON.stringify("x".repeat(ENTRY_BYTES - 2));
const MAX_PAGE_SIZE = 32 * 1024 * 1024;
const FAKE_CID = "QmXsYKgNH7XoZXdLko5uDvtWSRNE2AXuQ4u8KxVpCacrZx";

// The private surface of PageGenerator this test drives, the same two calls generation makes for a non-preloaded sort
interface PageGeneratorInternals {
    _chunkComments(opts: { comments: PageComment[]; firstPageSizeBytes: number; sizeOf: (entry: PageComment) => number }): PageComment[][];
    _addChunksToIpfs(opts: {
        chunks: PageComment[][];
        sortName: string;
        serialized: { sizeOf: (entry: PageComment) => number; stringsOf: (entries: PageComment[]) => string[] };
        embedFirst: boolean;
        source: { resolve: (entries: PageComment[]) => PageComment[] };
        budget: { acquire: (bytes: number) => Promise<() => void> };
    }): Promise<Record<string, { cids: string[] }>>;
}

// Generation is in-process page building against a stubbed kubo client: there is no RPC server in the path
describeSkipIfRpc("page-generator page size cap (#360)", () => {
    it("generates every page of a sort holding more than 1.5 GiB of entries, none over 32 MiB", async () => {
        const addedPageSizes: number[] = [];
        const pageGenerator = new PageGenerator({
            address: "page-size-cap-test",
            _log: testLog,
            _dbHandler: createFakeUnpinQueue(), // each page is recorded there before it is pinned (issue #671)
            _clientsManager: {
                getDefaultKuboRpcClient: () => ({
                    _client: {
                        add: async (content: string) => {
                            addedPageSizes.push(content.length); // ASCII only, so length is the byte size
                            return { path: FAKE_CID, cid: FAKE_CID, size: content.length };
                        },
                        routing: { provide: async function* () {} }
                    }
                })
            }
        } as unknown as ConstructorParameters<typeof PageGenerator>[0]);
        const internals = pageGenerator as unknown as PageGeneratorInternals;

        const comments = Array.from({ length: ENTRY_COUNT }, () => ({}) as PageComment);
        const sizeOf = () => ENTRY_BYTES;
        const chunks = internals._chunkComments({ comments, firstPageSizeBytes: 1024 * 1024, sizeOf });
        expect(chunks.flat()).to.have.length(ENTRY_COUNT); // the cap must not drop a tail
        let serializedEntryCount = 0;

        const res = await internals._addChunksToIpfs({
            chunks,
            sortName: "new",
            serialized: {
                sizeOf,
                stringsOf: (entries) => {
                    serializedEntryCount += entries.length;
                    return entries.map(() => ENTRY_JSON);
                }
            },
            embedFirst: false,
            source: { resolve: (entries) => entries },
            budget: { acquire: async () => () => {} }
        });

        expect(serializedEntryCount).to.equal(ENTRY_COUNT);
        expect(res.new.cids).to.have.length(chunks.length);
        expect(addedPageSizes).to.have.length(chunks.length);
        for (const size of addedPageSizes) expect(size).to.be.at.most(MAX_PAGE_SIZE);
        // Pages grow to the cap and stay there: most of a 1.6 GiB sort sits in full 32 MiB pages
        const fullPages = addedPageSizes.filter((size) => size > MAX_PAGE_SIZE - 2 * ENTRY_BYTES);
        expect(fullPages.length).to.be.greaterThan(40);
    });
});
