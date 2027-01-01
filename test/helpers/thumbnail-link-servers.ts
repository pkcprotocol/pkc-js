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
//
// Without a proxy, getThumbnailPropsOfLink fetches with linkpeek's createPinnedFetch, which resolves each hostname
// itself, refuses any private answer and connects to the address it checked. Test files for that path mock
// linkpeek/node so that the real createPinnedFetch resolves with lookupThumbnailTestHost (see
// get-thumbnail-props-of-link-without-proxy.test.ts). Test hostnames then resolve to THUMBNAIL_TEST_PUBLIC_ADDRESS,
// except THUMBNAIL_TEST_PRIVATE_DNS_HOST, which resolves to 127.0.0.1. createPinnedFetch refuses 127.0.0.1, so the
// origin cannot be given as the answer: while the servers are open, a connection to a test hostname goes to the HTTP
// or HTTPS origin's port, and an answer of THUMBNAIL_TEST_PUBLIC_ADDRESS is swapped for 127.0.0.1 after createPinnedFetch has
// checked it. Nothing is ever sent to THUMBNAIL_TEST_PUBLIC_ADDRESS.

export const THUMBNAIL_TEST_IMAGE_WIDTH = 640;
export const THUMBNAIL_TEST_IMAGE_HEIGHT = 360;
export const THUMBNAIL_TEST_HUGE_PAGE_BYTES = 50 * 1024 * 1024;

// The hostnames the HTTPS origin's certificate is valid for
export const THUMBNAIL_TEST_HTTPS_PAGE_HOST = "thumbnail-https-test.example";
export const THUMBNAIL_TEST_HTTPS_IMAGE_HOST = "thumbnail-https-image-test.example";
// The host that pages without og:image dimensions point their image at, over plain http
export const THUMBNAIL_TEST_HTTP_IMAGE_HOST = "thumbnail-image-test.example";
// What lookupThumbnailTestHost answers for a test hostname: a public address, which createPinnedFetch accepts
export const THUMBNAIL_TEST_PUBLIC_ADDRESS = "1.2.3.4";
// A public-looking hostname that lookupThumbnailTestHost resolves to 127.0.0.1
export const THUMBNAIL_TEST_PRIVATE_DNS_HOST = "thumbnail-private-dns-test.example";
// How many bytes /huge-image.jpg sends at most
const THUMBNAIL_TEST_HUGE_IMAGE_BYTES = 50 * 1024 * 1024;

const isTestHostname = (hostname: string): boolean => hostname.endsWith(".example");

// The lookup that test files pass to createPinnedFetch. It answers only for test hostnames, so a link that is not one
// fails instead of reaching the network.
export const lookupThumbnailTestHost = async (hostname: string): Promise<{ address: string; family: 4 }[]> => {
    if (!isTestHostname(hostname)) throw new Error(`lookupThumbnailTestHost only resolves .example hostnames, not ${hostname}`);
    return [{ address: hostname === THUMBNAIL_TEST_PRIVATE_DNS_HOST ? "127.0.0.1" : THUMBNAIL_TEST_PUBLIC_ADDRESS, family: 4 }];
};

const OG_IMAGE_WITH_DIMENSIONS = "https://images.example/thumbnail.png";

const pageWithDimensions = (ogImage: string) => `<!doctype html><html><head><title>Linked page</title>
<meta property="og:image" content="${ogImage}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
</head><body><p>hello</p></body></html>`;

const pageWithoutDimensions = (ogImage: string) => `<!doctype html><html><head><title>Linked page</title>
<meta property="og:image" content="${ogImage}">
</head><body><p>hello</p></body></html>`;

const padding = Buffer.from(`<meta name="padding" content="${"x".repeat(1000)}">\n`);

// A JPEG start-of-image marker followed by nothing but APP1 segments, which carry no dimensions. probe-image-size
// keeps reading such a stream to its end, looking for the frame header
const JPEG_START_OF_IMAGE = Buffer.from([0xff, 0xd8]);
const JPEG_APP1_SEGMENT = Buffer.concat([Buffer.from([0xff, 0xe1, 0xff, 0xff]), Buffer.alloc(0xffff - 2)]);

// Writes chunk until totalBytes are sent or the response closes, waiting for the socket to drain in between
const writeRepeatedly = ({
    res,
    chunk,
    totalBytes,
    onWrite,
    end
}: {
    res: http.ServerResponse;
    chunk: Buffer;
    totalBytes: number;
    onWrite: (bytes: number) => void;
    end?: string;
}): void => {
    let bytesSent = 0;
    const writeMore = (): void => {
        while (bytesSent < totalBytes) {
            bytesSent += chunk.length;
            onWrite(chunk.length);
            if (!res.write(chunk)) {
                res.once("drain", writeMore);
                return;
            }
        }
        res.end(end);
    };
    res.on("close", () => res.removeListener("drain", writeMore));
    writeMore();
};

// A page whose og:image comes first, followed by a <head> that never ends, compressed on the fly. It is only
// compressed as fast as the client reads it, and its padding compresses about a thousandfold, so a client that
// does not cap the decompressed bytes inflates it until it gives up
const sendEndlessCompressedPage = (res: http.ServerResponse, encoding: "gzip" | "br"): void => {
    const compressor =
        encoding === "gzip"
            ? zlib.createGzip({ level: 1 })
            : zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-encoding": encoding });
    compressor.pipe(res);
    const page = pageWithDimensions(OG_IMAGE_WITH_DIMENSIONS);
    compressor.write(page.slice(0, page.indexOf("</head>")));
    const paddingChunk = Buffer.concat(Array(64).fill(padding));
    // The client hangs up mid-stream on purpose, which can make the compressor error
    compressor.on("error", () => {});
    const writeMore = (): void => {
        while (!res.destroyed && !compressor.destroyed) {
            if (!compressor.write(paddingChunk)) {
                compressor.once("drain", writeMore);
                return;
            }
        }
    };
    res.on("close", () => {
        compressor.removeListener("drain", writeMore);
        compressor.destroy();
    });
    writeMore();
};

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
    /** Body bytes sent so far, counted only for /huge and /huge-image.jpg */
    bytesSent: number;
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
            const originRequest = { url: req.url!, secure, clientPort: req.socket.remotePort!, connectionClosed: false, bytesSent: 0 };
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
            else if (req.url === "/page-with-long-og-image")
                sendHtml(pageWithDimensions(`https://a${".".repeat(2500)}b.example/image.png`));
            else if (req.url === "/page-with-zero-width" || req.url === "/page-with-huge-width")
                sendHtml(
                    `<!doctype html><html><head><title>Linked page</title>
<meta property="og:image" content="http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/image.png">
<meta property="og:image:width" content="${req.url === "/page-with-zero-width" ? "0" : "999999999"}">
<meta property="og:image:height" content="630">
</head><body><p>hello</p></body></html>`
                );
            else if (req.url === "/page-with-private-dns-og-image")
                sendHtml(pageWithoutDimensions(`http://${THUMBNAIL_TEST_PRIVATE_DNS_HOST}/image.png`));
            else if (req.url === "/page-with-redirecting-og-image")
                sendHtml(pageWithoutDimensions(`http://${THUMBNAIL_TEST_HTTP_IMAGE_HOST}/redirect-image-to-loopback`));
            else if (req.url === "/body-image")
                // No og:image; the first body <img> asks to be shown at 64x64, which is not the size of the image
                sendHtml(
                    `<!doctype html><html><head><title>No og tags</title></head><body><img src="/image.png" width="64" height="64"></body></html>`
                );
            else if (req.url!.startsWith("/redirect/")) {
                // /redirect/<n>/<path> redirects n times, then lands on /<path>
                const [, , times, ...path] = req.url!.split("/");
                res.writeHead(302, {
                    location: Number(times) > 1 ? `/redirect/${Number(times) - 1}/${path.join("/")}` : `/${path.join("/")}`
                });
                res.end();
            } else if (req.url === "/stalled-page") {
                // Sends the start of a page without an og:image, then stalls without ending the response
                res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
                res.write("<!doctype html><html><head><title>Stalled page</title>");
            } else if (req.url === "/endless-gzip-page") sendEndlessCompressedPage(res, "gzip");
            else if (req.url === "/endless-brotli-page") sendEndlessCompressedPage(res, "br");
            else if (req.url === "/redirect-image-to-loopback") {
                res.writeHead(302, { location: `http://127.0.0.1:${originPort}/image.png` });
                res.end();
            } else if (req.url === "/image.png") {
                res.writeHead(200, { "content-type": "image/png", "content-length": png.length });
                res.end(png);
            } else if (req.url === "/image-stalled-before-header.png") {
                // Sends the PNG signature but not the header that holds the size, then stalls
                res.writeHead(200, { "content-type": "image/png" });
                res.write(png.subarray(0, 8));
            } else if (req.url === "/huge-image.jpg") {
                res.writeHead(200, { "content-type": "image/jpeg" });
                res.write(JPEG_START_OF_IMAGE);
                writeRepeatedly({
                    res,
                    chunk: JPEG_APP1_SEGMENT,
                    totalBytes: THUMBNAIL_TEST_HUGE_IMAGE_BYTES,
                    onWrite: (bytes) => (originRequest.bytesSent += bytes)
                });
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
                writeRepeatedly({
                    res,
                    chunk: padding,
                    totalBytes: THUMBNAIL_TEST_HUGE_PAGE_BYTES,
                    onWrite: (bytes) => {
                        originRequest.bytesSent += bytes;
                        hugePageBytesSent += bytes;
                    },
                    end: "</head><body></body></html>"
                });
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

    // Sends port-80 and port-443 connections createPinnedFetch opens for test hostnames to the HTTP and HTTPS origins
    // (other ports stay as requested so tests can hit dedicated raw TCP servers). createPinnedFetch connects with
    // http(s).request({ agent: false, lookup }), which opens the socket through createConnection on http.Agent.prototype
    // or https.Agent.prototype; each has its own. Patch those rather than net.createConnection: Node 22.19 and 22.20
    // copy net.createConnection onto the prototype when node:http loads, so a later net patch would never be called
    const toOrigin = (address: string): string => (address === THUMBNAIL_TEST_PUBLIC_ADDRESS ? "127.0.0.1" : address);
    const redirectToOrigin = (agentPrototype: http.Agent, defaultPort: number, targetOriginPort: number): (() => void) => {
        const createConnection = agentPrototype.createConnection;
        agentPrototype.createConnection = function (this: http.Agent, options: net.TcpNetConnectOpts, ...rest: unknown[]) {
            const checkedLookup = options?.lookup;
            if (options && typeof options === "object" && options.host && isTestHostname(options.host) && checkedLookup) {
                // The answer is swapped only after createPinnedFetch's lookup has checked it
                const lookup: net.LookupFunction = (hostname, lookupOptions, callback) =>
                    checkedLookup(hostname, lookupOptions, (error, address, family) => {
                        if (error) callback(error, address, family);
                        else if (Array.isArray(address))
                            callback(
                                null,
                                address.map((entry) => ({ ...entry, address: toOrigin(entry.address) })),
                                family
                            );
                        else callback(null, toOrigin(address), family);
                    });
                const targetPort = !options.port || Number(options.port) === defaultPort ? targetOriginPort : options.port;
                options = { ...options, port: targetPort, lookup };
            }
            return Reflect.apply(createConnection, this, [options, ...rest]);
        } as typeof http.Agent.prototype.createConnection;
        return () => {
            agentPrototype.createConnection = createConnection;
        };
    };
    const restoreHttpConnections = redirectToOrigin(http.Agent.prototype, 80, originPort);
    const restoreHttpsConnections = redirectToOrigin(https.Agent.prototype, 443, httpsOriginPort);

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
            restoreHttpConnections();
            restoreHttpsConnections();
            tls.setDefaultCACertificates(defaultCaCertificates);
            for (const server of servers) server.closeAllConnections();
            for (const server of servers) await new Promise((resolve) => server.close(resolve));
        }
    };
};
