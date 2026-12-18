import { autoTLS } from "@ipshipyard/libp2p-auto-tls";
import { autoNAT } from "@libp2p/autonat";
import { bootstrap } from "@libp2p/bootstrap";
import { http } from "@libp2p/http";
import { keychain } from "@libp2p/keychain";
import { isPrivateIp } from "@libp2p/utils";
import { multiaddr, type Multiaddr } from "@multiformats/multiaddr";
import { WebSockets } from "@multiformats/multiaddr-matcher";
import type { Logger } from "@pkcprotocol/pkc-logger";
import type { Libp2pOptions } from "libp2p";

// Browsers open a WebSocket only over TLS, with a certificate they trust. AutoTLS gets a node one for the name
// <ip>.<peer id>.libp2p.direct, from Let's Encrypt, with no setup by the operator (issue #708). bitsocial-seeder's votes node
// runs the same services in production.
//
// The certificate and its key are kept in the node's datastore, so a restart does not ask for another.

// The libp2p `addresses` option, as a caller gives it
type AddressesOption = { listen?: string[]; announce?: string[]; appendAnnounce?: string[] };

// Public peers that tell a node which address it is reachable at (AutoNAT), as Helia's and Kubo's defaults
const BOOTSTRAP_PEERS = [
    "/dnsaddr/bootstrap.libp2p.io/p2p/QmNnooDu7bfjPFoTZYxMNLWUQJyrVwtbZg5gBMjTezGAJN",
    "/dnsaddr/bootstrap.libp2p.io/p2p/QmQCU2EcMqAqQPR2i9bChDtGNJchTbq5TbXJJ16u19uLTa",
    "/dnsaddr/bootstrap.libp2p.io/p2p/QmbLHAnMoJPWSCR5Zhtx6BHJX9KiKNN6tpvbUcqanj75Nb",
    "/dnsaddr/bootstrap.libp2p.io/p2p/QmcZf59bWwK5XFi76CZX8cbJ4BhTzzA3gU1ZjYZcYW3dwt"
];

const ipOf = (addr: Multiaddr) => addr.getComponents().find(({ name }) => name === "ip4" || name === "ip6")?.value;
const isLoopback = (ip: string) => ip.startsWith("127.") || ip === "::1";
const isSecureWebSocket = (addr: string) => /\/(wss|tls(\/sni\/[^/]+)?\/ws)(\/|$)/.test(addr);

// The public addresses among the ones the operator states
function publicAddrsStated(addresses: AddressesOption): Multiaddr[] {
    return (addresses.appendAnnounce ?? [])
        .map((addr) => multiaddr(addr))
        .filter((addr) => {
            const ip = ipOf(addr);
            return ip !== undefined && isPrivateIp(ip) !== true;
        });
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
        autoNAT: autoNAT(),
        // Without autoConfirmAddress the secure address is not announced until some peer has dialed it, and browsers learn it
        // only from the announcement
        autoTLS: autoTLS({ autoConfirmAddress: true })
    };
    return {
        // libp2p's type of a service does not know that services are handed each other, which autoTLS needs of http
        services: services as unknown as NonNullable<Libp2pOptions["services"]>,
        // AutoTLS waits for a public address. With none stated, these peers are asked to confirm one
        ...(publicAddrsStated(addresses).length === 0 ? { peerDiscovery: [bootstrap({ list: BOOTSTRAP_PEERS })] } : {})
    };
}

type StartedLibp2p = {
    getMultiaddrs(): Multiaddr[];
    addEventListener(type: "certificate:provision" | "certificate:renew", listener: () => void): void;
};

// Once the node has started
export function afterAutoTlsNodeStarted({
    libp2p,
    addresses,
    log
}: {
    libp2p: StartedLibp2p;
    addresses: AddressesOption;
    log: Logger;
}): void {
    // libp2p announces a stated address, but gives only a confirmed one its secure twin. `components` is how libp2p's own
    // services reach the address manager; the public interface has no way to confirm an address
    const { addressManager } = (
        libp2p as unknown as {
            components: { addressManager: { confirmObservedAddr(addr: Multiaddr, options: { type: "observed"; ttl: number }): void } };
        }
    ).components;
    const tenYearsMs = 10 * 365 * 24 * 60 * 60 * 1000;
    for (const addr of publicAddrsStated(addresses)) addressManager.confirmObservedAddr(addr, { type: "observed", ttl: tenYearsMs });
    if (addresses.announce?.length)
        log.error(
            "libp2pOptions.addresses.announce replaces every address the node finds for itself, the secure WebSocket address of its AutoTLS certificate too, so browsers cannot find this node. Use addresses.appendAnnounce instead"
        );
    log("Waiting for a public address, for which AutoTLS then gets a certificate (a few minutes on the first run)");
    libp2p.addEventListener("certificate:provision", () => log("AutoTLS has a certificate, browsers can connect over WebSocket"));
    libp2p.addEventListener("certificate:renew", () => log("AutoTLS renewed the certificate"));
}
