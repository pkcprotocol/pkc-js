// TLS in, plain TCP out: node tls-proxy.mjs <cert.pem> <key.pem> <port> <target port>. See browser-readers.mjs.
import fs from "node:fs";
import net from "node:net";
import tls from "node:tls";

const [certPath, keyPath, port, targetPort] = process.argv.slice(2);
const server = tls.createServer({ cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath), noDelay: true }, (client) => {
    const target = net.connect({ port: Number(targetPort), host: "127.0.0.1", noDelay: true });
    client.pipe(target).pipe(client);
    const end = () => (client.destroy(), target.destroy());
    for (const socket of [client, target]) socket.on("error", end).on("close", end);
});
server.listen(Number(port), "127.0.0.1", () => console.log("ready"));
process.on("SIGTERM", () => process.exit(0));
