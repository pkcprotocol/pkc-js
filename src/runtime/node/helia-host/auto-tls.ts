import os from "node:os";
import { autoTLS } from "@ipshipyard/libp2p-auto-tls";
import { bootstrap } from "@libp2p/bootstrap";
import { http } from "@libp2p/http";
import { keychain } from "@libp2p/keychain";
import { isPrivateIp } from "@libp2p/utils";
import { multiaddr, type Multiaddr } from "@multiformats/multiaddr";
import { WebSockets } from "@multiformats/multiaddr-matcher";
import { Key, type Datastore } from "interface-datastore";
import type { Logger } from "@pkcprotocol/pkc-logger";
import type { Libp2pOptions } from "libp2p";

// Browsers open a WebSocket only over TLS, with a certificate they trust. AutoTLS gets a node one for the name
// <ip>.<peer id>.libp2p.direct, from Let's Encrypt, with no setup by the operator (issue #708). bitsocial-seeder's votes node
// runs the same services in production.
//
// The certificate and its key are kept in the node's datastore, so a restart does not ask for another.
//
// AutoTLS acts only on an address libp2p counts as confirmed. libp2p leaves confirming to AutoNAT, which wants four peers in
// four different networks to dial back, and finds them through the DHT. pkc-js runs no DHT, and the bootstrap peers alone never
// add up to that (tried on a public server). So the address is proposed here: the one the operator states, one on a network
// interface, or the one bootstrap peers see. A wrong guess gets no certificate, as the broker dials it before it answers.

// The libp2p `addresses` option, as a caller gives it
type AddressesOption = { listen?: string[]; announce?: string[]; appendAnnounce?: string[] };

// Public peers that tell a node behind NAT which address they see it at, the same as Helia's and Kubo's defaults
const BOOTSTRAP_PEERS = [
    "/dnsaddr/bootstrap.libp2p.io/p2p/QmNnooDu7bfjPFoTZYxMNLWUQJyrVwtbZg5gBMjTezGAJN",
    "/dnsaddr/bootstrap.libp2p.io/p2p/QmQCU2EcMqAqQPR2i9bChDtGNJchTbq5TbXJJ16u19uLTa",
    "/dnsaddr/bootstrap.libp2p.io/p2p/QmbLHAnMoJPWSCR5Zhtx6BHJX9KiKNN6tpvbUcqanj75Nb",
    "/dnsaddr/bootstrap.libp2p.io/p2p/QmcZf59bWwK5XFi76CZX8cbJ4BhTzzA3gU1ZjYZcYW3dwt"
];

const BOOTSTRAP_PEER_IDS = new Set(BOOTSTRAP_PEERS.map((addr) => addr.slice(addr.lastIndexOf("/") + 1)));
const BOOTSTRAP_PEERS_THAT_MUST_AGREE = 2;
// How long AutoTLS lets the node's addresses settle before it acts, loading a certificate it has included. Its default is 5 s
const PROVISION_DELAY_MS = 500;
const CERTIFICATE_KEY = new Key("/libp2p/auto-tls/certificate"); // autoTLS's default
// With a certificate from an earlier run, how long the start waits for the secure address
const SECURE_ADDRESS_TIMEOUT_MS = 10_000;

const ipOf = (addr: Multiaddr) => addr.getComponents().find(({ name }) => name === "ip4" || name === "ip6")?.value;
const isLoopback = (ip: string) => ip.startsWith("127.") || ip === "::1";
const isSecureWebSocket = (addr: string) => /\/(wss|tls(\/sni\/[^/]+)?\/ws)(\/|$)/.test(addr);

const hasPublicIp = (addr: Multiaddr) => {
    const ip = ipOf(addr);
    return ip !== undefined && isPrivateIp(ip) !== true;
};

const publicAddrsStated = (addresses: AddressesOption) =>
    (addresses.appendAnnounce ?? []).map((addr) => multiaddr(addr)).filter(hasPublicIp);

// Whether peers have to be asked for the public address. Only IPv4 counts: a machine behind NAT often has a public IPv6 address,
// which browsers on an IPv4 network cannot reach
export function publicIpHasToBeAsked(addresses: AddressesOption, interfaces = os.networkInterfaces()): boolean {
    const onAnInterface = Object.values(interfaces)
        .flat()
        .some((address) => address?.family === "IPv4" && !address.internal && isPrivateIp(address.address) !== true);
    return !onAnInterface && !publicAddrsStated(addresses).some((addr) => addr.toString().startsWith("/ip4/"));
}

// The public IPv4 address enough bootstrap peers say they see this node at. Nobody else is believed: any reader can connect, and
// could have the host announce a false address
export function createObservedIpVote(): (args: { peerId: string; observedAddr: Multiaddr | undefined }) => string | undefined {
    const votes = new Map<string, Set<string>>();
    return ({ peerId, observedAddr }) => {
        if (!observedAddr || !BOOTSTRAP_PEER_IDS.has(peerId) || !observedAddr.toString().startsWith("/ip4/") || !hasPublicIp(observedAddr))
            return undefined;
        const ip = ipOf(observedAddr)!;
        const voters = votes.get(ip) ?? new Set<string>();
        voters.add(peerId);
        votes.set(ip, voters);
        return voters.size >= BOOTSTRAP_PEERS_THAT_MUST_AGREE ? ip : undefined;
    };
}

// When the node listens for WebSockets from other machines, unless the operator terminates TLS in front of it and says so
export function autoTlsIsWanted(addresses: AddressesOption): boolean {
    if ([...(addresses.announce ?? []), ...(addresses.appendAnnounce ?? [])].some(isSecureWebSocket)) return false;
    return (addresses.listen ?? [])
        .map((addr) => multiaddr(addr))
        .some((addr) => {
            const ip = ipOf(addr);
            // A plain /ws address, not /tls/ws: the listener serves both on one port once it has the certificate, and one that
            // starts as /tls/ws without any refuses every handshake for good
            return WebSockets.exactMatch(addr) && ip !== undefined && !isLoopback(ip);
        });
}

// What to add to the node's libp2p options
export function autoTlsLibp2pOptions(addresses: AddressesOption): Pick<Libp2pOptions, "services" | "peerDiscovery"> {
    const services = {
        // autoTLS keeps its keys in the keychain, and proves its peer id to the certificate broker over libp2p's http
        keychain: keychain(),
        http: http(),
        // Without autoConfirmAddress the secure address is not announced until some peer has dialed it, and browsers learn it
        // only from the announcement
        autoTLS: autoTLS({ autoConfirmAddress: true, provisionDelay: PROVISION_DELAY_MS })
    };
    return {
        // libp2p's type of a service does not know that services are handed each other, which autoTLS needs of http
        services: services as unknown as NonNullable<Libp2pOptions["services"]>,
        ...(publicIpHasToBeAsked(addresses) ? { peerDiscovery: [bootstrap({ list: BOOTSTRAP_PEERS })] } : {})
    };
}

type IdentifyResult = { peerId: { toString(): string }; observedAddr?: Multiaddr };
type StartedLibp2p = {
    getMultiaddrs(): Multiaddr[];
    addEventListener(type: "certificate:provision" | "certificate:renew", listener: () => void): void;
    addEventListener(type: "peer:identify", listener: (event: CustomEvent<IdentifyResult>) => void): void;
};
// How libp2p's own services reach each other; the public interface has no way to confirm an address
type Libp2pComponents = {
    addressManager: { confirmObservedAddr(addr: Multiaddr, options: { type: "observed" | "transport"; ttl: number }): void };
    transportManager: { getAddrs(): Multiaddr[] };
};

// Once the node has started. Resolves when it has its secure address, if it has a certificate from an earlier run: its
// communities are announced right after, and a browser that found them at the plain address could not connect
export async function afterAutoTlsNodeStarted({
    libp2p,
    datastore,
    addresses,
    log
}: {
    libp2p: StartedLibp2p;
    datastore: Pick<Datastore, "has">;
    addresses: AddressesOption;
    log: Logger;
}): Promise<void> {
    const { addressManager, transportManager } = (libp2p as unknown as { components: Libp2pComponents }).components;
    const ttl = 10 * 365 * 24 * 60 * 60 * 1000;
    // libp2p announces a stated address as it is, but gives only a confirmed one its secure twin
    for (const addr of publicAddrsStated(addresses)) addressManager.confirmObservedAddr(addr, { type: "observed", ttl });
    const listening = transportManager.getAddrs();
    for (const addr of listening.filter(hasPublicIp)) addressManager.confirmObservedAddr(addr, { type: "transport", ttl });
    if (publicIpHasToBeAsked(addresses)) {
        const vote = createObservedIpVote();
        let found: string | undefined;
        libp2p.addEventListener("peer:identify", ({ detail }) => {
            const ip = vote({ peerId: detail.peerId.toString(), observedAddr: detail.observedAddr });
            if (!ip || ip === found) return;
            found = ip;
            log("Other peers see this node at a public address, which it now announces with the ports it listens on");
            // Behind NAT, the same ports have to be forwarded to this machine
            const suffixes = new Set(listening.map(String).flatMap((addr) => /^\/ip4\/[^/]+(\/tcp\/\d+(?:\/ws)?)$/.exec(addr)?.[1] ?? []));
            for (const suffix of suffixes) addressManager.confirmObservedAddr(multiaddr(`/ip4/${ip}${suffix}`), { type: "observed", ttl });
        });
    }
    if (addresses.announce?.length)
        log.error(
            "libp2pOptions.addresses.announce replaces every address the node finds for itself, the secure WebSocket address of its AutoTLS certificate too, so browsers cannot find this node. Use addresses.appendAnnounce instead"
        );
    libp2p.addEventListener("certificate:provision", () => log("AutoTLS has a certificate, browsers can connect over WebSocket"));
    libp2p.addEventListener("certificate:renew", () => log("AutoTLS renewed the certificate"));
    if (!(await datastore.has(CERTIFICATE_KEY))) {
        log("AutoTLS gets a certificate once the node has a public address, which can take a few minutes. Browsers can connect after that");
        return;
    }
    const deadline = Date.now() + SECURE_ADDRESS_TIMEOUT_MS;
    while (!libp2p.getMultiaddrs().some((addr) => hasPublicIp(addr) && isSecureWebSocket(addr.toString()))) {
        if (Date.now() > deadline) {
            log("The node has a certificate but no public address yet, so it starts without one that browsers can use");
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}
