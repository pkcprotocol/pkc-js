import { expect, it, vi } from "vitest";
import PKC from "../../../dist/node/index.js";
import { calculateIpfsCid } from "../../../dist/node/ipfs-cid.js";
import { signCommunity } from "../../../dist/node/signer/signatures.js";
import { timestamp } from "../../../dist/node/util.js";
import type { CommunityIpfsType } from "../../../dist/node/community/types.js";

const gateways = ["http://localhost:25080", "http://localhost:25081", "http://localhost:25082"];

it.each([
    ["an older 200 before two 304s", ["older", "304", "304"]],
    ["an older 200 after two 304s", ["304", "304", "older"]],
    ["three distinct older records", ["older", "older", "older"]],
    ["a different CID with the same timestamp", ["304", "same-time", "304"]],
    ["an older record and two failures", ["503", "older", "503"]],
    ["an older record followed by a late winner", ["older", "304", "newer"]]
] as const)("community keeps polling after %s", async (_, responses) => {
    const pkc = await PKC({
        noData: true,
        ipfsGatewayUrls: gateways,
        httpRoutersOptions: [],
        pubsubKuboRpcClientsOptions: [],
        updateInterval: 100
    });
    const signer = await pkc.createSigner();
    const now = timestamp();
    const makeRecord = async (age: number, title: string) => {
        const community: Omit<CommunityIpfsType, "signature"> = {
            title,
            challenges: [],
            createdAt: now - 3600,
            updatedAt: now - age,
            encryption: { publicKey: signer.publicKey, type: "ed25519-aes-gcm" },
            pubsubTopic: signer.address,
            statsCid: "QmYHzA8euDgUpNy3fh7JRwpPwt6jCgF35YTutYkyGGyr8f",
            protocolVersion: "1.0.0"
        };
        const signature = await signCommunity({ community, signer, log: pkc._log });
        const body = JSON.stringify({ ...community, signature });
        return { body, cid: await calculateIpfsCid(body) };
    };
    const current = await makeRecord(120, "current");
    const newer = await makeRecord(60, "newer");
    const community = await pkc.createCommunity({ address: signer.address });
    const pending = new Map<string, (response: Response) => void>();
    const nativeFunctions = typeof window === "undefined" ? PKC.nativeFunctions.node : PKC.nativeFunctions.browser;
    const fetchSpy = vi.spyOn(nativeFunctions, "fetch").mockImplementation(async (input, init) => {
        const origin = new URL(String(input)).origin;
        const etag = new Headers(init?.headers).get("if-none-match");
        if (!etag) return new Response(current.body);
        // Only the first conditional poll is held. A newer record must be picked up either
        // on this poll (the late winner) or, when no gateway is newer, on the next one.
        if (pending.has(origin))
            return responses.some((r) => r === "newer") ? new Response(null, { status: 304 }) : new Response(newer.body);
        return new Promise<Response>((resolve) => pending.set(origin, resolve));
    });
    try {
        const updates: string[] = [];
        const errors: Error[] = [];
        community.on("update", () => updates.push(community.updateCid!));
        community.on("error", (error) => errors.push(error));
        await community.update();
        await vi.waitFor(() => expect(pending.size).toBe(gateways.length), { timeout: 3000 });
        for (const [i, kind] of responses.entries()) {
            const gateway = community.clients.ipfsGateways[gateways[i]];
            const respond = pending.get(gateways[i])!;
            expect(gateway.state).toBe("fetching-ipns");
            if (kind === "304") respond(new Response(null, { status: 304, headers: { etag: '"' + current.cid + '"' } }));
            else if (kind === "503") respond(new Response(null, { status: 503 }));
            else if (kind === "newer") respond(new Response(newer.body));
            else respond(new Response((await makeRecord(kind === "older" ? 240 : 120, "alternative " + i)).body));
            // Release each response only once the previous gateway has finished validation.
            await vi.waitFor(() => expect(gateway.state).toBe("stopped"));
        }
        await vi.waitFor(() => expect(updates).toEqual([current.cid, newer.cid]), { timeout: 3000 });
        expect(errors).toEqual([]);
    } finally {
        await community.stop();
        fetchSpy.mockRestore();
        await pkc.destroy();
    }
});
