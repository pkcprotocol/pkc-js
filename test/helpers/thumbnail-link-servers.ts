import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";
import forge from "node-forge";

// Local servers for testing getThumbnailPropsOfLink and settings.fetchThumbnailUrlsProxyUrl without the network.
//
//   - an HTTP origin and an HTTPS origin that play every linked site and every image host
//   - an HTTP proxy that plays settings.fetchThumbnailUrlsProxyUrl and sends every host it is asked for to
//     those origins: plain requests to the HTTP origin, CONNECT tunnels for port 443 to the HTTPS origin
//
// Test links use .example hostnames, which never resolve, so a page or image can only be reached through the
// proxy. The origins also record which client port each request came from, and the proxy records the ports it
// connected from, so a test can assert that nothing reached an origin without going through the proxy.

export const THUMBNAIL_TEST_IMAGE_WIDTH = 640;
export const THUMBNAIL_TEST_IMAGE_HEIGHT = 360;
export const THUMBNAIL_TEST_HUGE_PAGE_BYTES = 50 * 1024 * 1024;

// The hostnames the HTTPS origin's certificate is valid for
export const THUMBNAIL_TEST_HTTPS_PAGE_HOST = "thumbnail-https-test.example";
export const THUMBNAIL_TEST_HTTPS_IMAGE_HOST = "thumbnail-https-image-test.example";
// The host that pages without og:image dimensions point their image at, over plain http
export const THUMBNAIL_TEST_HTTP_IMAGE_HOST = "thumbnail-image-test.example";

const OG_IMAGE_WITH_DIMENSIONS = "https://images.example/thumbnail.png";

const pageWithDimensions = (ogImage: string) => `<!doctype html><html><head><title>Linked page</title>
<meta property="og:image" content="${ogImage}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
</head><body><p>hello</p></body></html>`;

const pageWithoutDimensions = (ogImage: string) => `<!doctype html><html><head><title>Linked page</title>
<meta property="og:image" content="${ogImage}">
</head><body><p>hello</p></body></html>`;

// A PNG that is only its header, which is all an image-size probe reads
const buildPng = ({ width, height }: { width: number; height: number }): Buffer => {
    const chunk = (type: string, data: Buffer): Buffer => {
        const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(zlib.crc32(typeAndData));
        return Buffer.concat([length, typeAndData, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.writeUInt8(8, 8); // bit depth
    header.writeUInt8(6, 9); // RGBA
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", header),
        chunk("IEND", Buffer.alloc(0))
    ]);
};

const createSelfSignedCertificate = ({ hostnames }: { hostnames: string[] }): { key: string; cert: string } => {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = "01";
    cert.validity.notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);
    cert.validity.notAfter = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const name = [{ name: "commonName", value: "thumbnail link test origin" }];
    cert.setSubject(name);
    cert.setIssuer(name);
    cert.setExtensions([
        { name: "basicConstraints", cA: true },
        { name: "subjectAltName", altNames: hostnames.map((hostname) => ({ type: 2, value: hostname })) }
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    return { key: forge.pki.privateKeyToPem(keys.privateKey), cert: forge.pki.certificateToPem(cert) };
};

export interface ThumbnailLinkOriginRequest {
    url: string;
    secure: boolean;
    clientPort: number;
    /** Whether the connection this request came in on has closed */
    connectionClosed: boolean;
}

export interface ThumbnailLinkServers {
    /** Port of the plain HTTP origin, on 127.0.0.1 */
    originPort: number;
    /** What a test passes as settings.fetchThumbnailUrlsProxyUrl */
    proxyUrl: string;
    /** Every request an origin received, in order */
    originRequests: ThumbnailLinkOriginRequest[];
    /** Every request the proxy received: "GET http://host/path" for plain requests, "CONNECT host:port" for tunnels */
    proxyRequests: string[];
    /** The urls of originRequests, in order */
    originRequestUrls: () => string[];
    /** The urls of the origin requests that did not come through the proxy */
    directOriginRequestUrls: () => string[];
    hugePageBytesSent: () => number;
    /** Forgets the recorded requests. Call it at the start of each test */
    reset: () => void;
    close: () => Promise<void>;
}

export const createThumbnailLinkServers = async (): Promise<ThumbnailLinkServers> => {
    const originRequests: ThumbnailLinkOriginRequest[] = [];
    const proxyRequests: string[] = [];
    const proxyClientPorts = new Set<number>();
    let hugePageBytesSent = 0;
    let originPort = 0;
    let httpsOriginPort = 0;
    const png = buildPng({ width: THUMBNAIL_TEST_IMAGE_WIDTH, height: THUMBNAIL_TEST_IMAGE_HEIGHT });

    const handleOriginRequest =
        ({ secure }: { secure: boolean }) =>
        (req: http.IncomingMessage, res: http.ServerResponse): void => {
            const originRequest = { url: req.url!, secure, clientPort: req.socket.remotePort!, connectionClosed: false };
            originRequests.push(originRequest);
            req.socket.once("close", () => (originRequest.connectionClosed = true));
            const sendHtml = (html: string): void => {
                res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
                res.end(html);
            };
            if (req.url === "/page") sendHtml(pageWithDimensions(OG_IMAGE_WITH_DIMENSIONS));
            else if (req.url === "/relative-og-image") sendHtml(pageWithDimensions("/images/thumbnail.png"));
            else if (req.url === "/page-without-dimensions")
                sendHtml(
                    pageWithoutDimensions(
                        secure
                            ? `https://${THUMBNAIL_TEST_HTTPS_IMAGE_HOST}/image.png`
                            : `http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/image.png`
                    )
                );
            else if (req.url === "/page-with-private-og-image") sendHtml(pageWithoutDimensions(`http://127.0.0.1:${originPort}/image.png`));
            else if (req.url === "/page-with-sized-private-og-image")
                sendHtml(pageWithDimensions(`http://127.0.0.1:${originPort}/image.png`));
            else if (req.url === "/page-with-redirecting-og-image")
                sendHtml(pageWithoutDimensions(`http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/redirect-image-to-loopback`));
            else if (req.url === "/body-image")
                // No og:image; the first body <img> carries its size, and the image itself answers 404
                sendHtml(
                    `<!doctype html><html><head><title>No og tags</title></head><body><img src="/images/missing.png" width="640" height="480"></body></html>`
                );
            else if (req.url === "/redirect-image-to-loopback") {
                res.writeHead(302, { location: `http://127.0.0.1:${originPort}/image.png` });
                res.end();
            } else if (req.url === "/image.png") {
                res.writeHead(200, { "content-type": "image/png", "content-length": png.length });
                res.end(png);
            } else if (req.url === "/stalled-image.png") {
                // Sends the PNG header, which is all the probe needs, then stalls without ending the response
                res.writeHead(200, { "content-type": "image/png" });
                res.write(png.subarray(0, png.length - 12));
            } else if (req.url === "/redirect-to-loopback") {
                res.writeHead(302, { location: `http://127.0.0.1:${originPort}/page` });
                res.end();
            } else if (req.url === "/huge") {
                // og:image comes first, then 50 MB more of the same <head>
                const page = pageWithDimensions(OG_IMAGE_WITH_DIMENSIONS);
                res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
                res.write(page.slice(0, page.indexOf("</head>")));
                const padding = Buffer.from(`<meta name="padding" content="${"x".repeat(1000)}">\n`);
                const writeMore = (): void => {
                    while (hugePageBytesSent < THUMBNAIL_TEST_HUGE_PAGE_BYTES) {
                        hugePageBytesSent += padding.length;
                        if (!res.write(padding)) {
                            res.once("drain", writeMore);
                            return;
                        }
                    }
                    res.end("</head><body></body></html>");
                };
                res.on("close", () => res.removeListener("drain", writeMore));
                writeMore();
            } else {
                res.writeHead(404);
                res.end();
            }
        };

    const certificate = createSelfSignedCertificate({ hostnames: [THUMBNAIL_TEST_HTTPS_PAGE_HOST, THUMBNAIL_TEST_HTTPS_IMAGE_HOST] });
    const origin = http.createServer(handleOriginRequest({ secure: false }));
    const httpsOrigin = https.createServer({ key: certificate.key, cert: certificate.cert }, handleOriginRequest({ secure: true }));

    const proxy = http.createServer((req, res) => {
        proxyRequests.push(`${req.method} ${req.url}`);
        const target = new URL(req.url!);
        const upstream = http.request(
            {
                host: "127.0.0.1",
                port: originPort,
                path: target.pathname + target.search,
                method: req.method,
                headers: req.headers,
                agent: false
            },
            (upstreamRes) => {
                res.writeHead(upstreamRes.statusCode!, upstreamRes.headers);
                upstreamRes.pipe(res);
            }
        );
        upstream.on("socket", (socket) => socket.once("connect", () => proxyClientPorts.add(socket.localPort!)));
        upstream.on("error", () => res.destroy());
        res.on("close", () => upstream.destroy());
        req.pipe(upstream);
    });
    proxy.on("connect", (req, clientSocket: net.Socket, head) => {
        proxyRequests.push(`CONNECT ${req.url}`);
        const targetPort = req.url!.endsWith(":443") ? httpsOriginPort : originPort;
        const upstream = net.connect(targetPort, "127.0.0.1", () => {
            proxyClientPorts.add(upstream.localPort!);
            clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        upstream.on("error", () => clientSocket.destroy());
        upstream.on("close", () => clientSocket.destroy());
        clientSocket.on("error", () => upstream.destroy());
        clientSocket.on("close", () => upstream.destroy());
    });

    const servers = [origin, httpsOrigin, proxy];
    for (const server of servers) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    originPort = (origin.address() as AddressInfo).port;
    httpsOriginPort = (httpsOrigin.address() as AddressInfo).port;

    // Trust the HTTPS origin's certificate for the rest of this test file
    const defaultCaCertificates = tls.getCACertificates("default");
    tls.setDefaultCACertificates([...defaultCaCertificates, certificate.cert]);

    return {
        originPort,
        proxyUrl: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
        originRequests,
        proxyRequests,
        originRequestUrls: () => originRequests.map((request) => request.url),
        directOriginRequestUrls: () =>
            originRequests.filter((request) => !proxyClientPorts.has(request.clientPort)).map((request) => request.url),
        hugePageBytesSent: () => hugePageBytesSent,
        reset: () => {
            originRequests.length = 0;
            proxyRequests.length = 0;
            hugePageBytesSent = 0;
        },
        close: async () => {
            tls.setDefaultCACertificates(defaultCaCertificates);
            for (const server of servers) server.closeAllConnections();
            for (const server of servers) await new Promise((resolve) => server.close(resolve));
        }
    };
};
