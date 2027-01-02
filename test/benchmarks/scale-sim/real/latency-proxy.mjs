// A TCP proxy that delays every chunk by a fixed time in each direction, so two Kubo nodes on one machine talk as if
// a network were between them (issue #763): node latency-proxy.mjs <listen port> <target port> <one-way delay ms>
import net from "node:net";

const [listenPort, targetPort, delayMs] = process.argv.slice(2).map(Number);
// PROXY_LOG=1 prints every chunk as it enters the proxy: ms since start, direction, bytes (the payload is encrypted)
const trace = process.env.PROXY_LOG === "1";
const relay = (from, to, direction) => {
    from.on("data", (chunk) => {
        if (trace) console.log(`${performance.now().toFixed(0)} ${direction} ${chunk.length}`);
        setTimeout(() => to.writable && to.write(chunk), delayMs);
    });
    from.on("end", () => setTimeout(() => to.end(), delayMs));
    from.on("error", () => to.destroy());
};
net.createServer((client) => {
    const target = net.connect(targetPort, "127.0.0.1");
    client.setNoDelay(true);
    target.setNoDelay(true);
    relay(client, target, "reader->host");
    relay(target, client, "host->reader");
}).listen(listenPort, "127.0.0.1", () => console.log(`proxy :${listenPort} -> :${targetPort}, ${delayMs} ms each way`));
