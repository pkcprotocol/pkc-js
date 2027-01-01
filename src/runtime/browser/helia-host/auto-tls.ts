// A browser listens on nothing, so it needs no certificate (see runtime/node/helia-host/auto-tls.ts)
export function autoTlsIsWanted(_addresses: unknown): boolean {
    return false;
}

export function autoTlsLibp2pOptions(_addresses: unknown): { services: Record<string, never>; peerDiscovery?: undefined } {
    return { services: {} };
}

export async function afterAutoTlsNodeStarted(_args: unknown): Promise<void> {}
