import "reflect-metadata";
import { createPrivateKey } from "node:crypto";
import * as x509 from "@peculiar/x509";
import { generateKeyPair } from "@libp2p/crypto/keys";
import { Key } from "interface-datastore";
import type { PKC } from "../../dist/node/pkc/pkc.js";

// What AutoTLS leaves in the datastore and keychain of a Helia host once it has its certificate (issue #708). Issuing one
// takes a public machine and Let's Encrypt, so a test gives the node a certificate of its own: the node's next start finds
// it and has its WebSocket Secure address at once. Nobody signed it, so whoever dials has to be told to accept it
export async function giveAutoTlsCertificate(pkc: PKC) {
    const client = Object.values(pkc.clients.libp2pJsClients)[0];
    const { services } = client._helia.libp2p as unknown as {
        services: { keychain: { importKey(name: string, key: unknown): Promise<unknown> } };
    };
    const key = await generateKeyPair("RSA", 2048);
    await services.keychain.importKey("auto-tls-certificate-private-key", key);
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const { subtle } = x509.cryptoProvider.get();
    const pkcs8 = createPrivateKey({ key: Buffer.from(key.raw), format: "der", type: "pkcs1" }).export({
        format: "der",
        type: "pkcs8"
    });
    const privateKey = await subtle.importKey("pkcs8", new Uint8Array(pkcs8), algorithm, true, ["sign"]);
    const { kty, n, e } = await subtle.exportKey("jwk", privateKey);
    const publicKey = await subtle.importKey("jwk", { kty, n, e }, algorithm, true, ["verify"]);
    const day = 24 * 60 * 60 * 1000;
    const certificate = await x509.X509CertificateGenerator.createSelfSigned({
        name: "CN=pkc-js test",
        notBefore: new Date(Date.now() - day),
        notAfter: new Date(Date.now() + 30 * day),
        signingAlgorithm: algorithm,
        keys: { privateKey, publicKey }
    });
    const datastore = client._host!.storage.datastore;
    datastore.put(new Key("/libp2p/auto-tls/certificate"), new TextEncoder().encode(certificate.toString("pem")));
}
