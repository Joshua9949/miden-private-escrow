import { defineConfig } from "vite";
import { midenVitePlugin } from "@miden-sdk/vite-plugin";
import net from "node:net";
import tls from "node:tls";
import http2 from "node:http2";

// This machine's egress proxy cannot be used by Chromium (CONNECT auth
// fails) or by native gRPC. Node fetch honours the proxy env, so the dev
// server forwards gRPC-Web / faucet HTTP traffic to the testnet services.
// The remote prover's ALB requires HTTP/2 (HTTP/1.1 gets 464), so prover
// requests go through a manual CONNECT tunnel + node:http2.
const TARGETS = {
  "/__rpc": "https://rpc.testnet.miden.io",
  "/__transport": "https://transport.testnet.miden.io",
  "/__faucet": "https://faucet-api.testnet.miden.io",
  "/__prover": "https://tx-prover.testnet.miden.io",
};

function proxyTunnel(host, port) {
  return new Promise((resolve, reject) => {
    const proxyUrl = new URL(
      process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy,
    );
    const socket = net.connect(Number(proxyUrl.port), proxyUrl.hostname, () => {
      const auth = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
      ).toString("base64");
      socket.write(
        `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n` +
          `Proxy-Authorization: Basic ${auth}\r\n\r\n`,
      );
    });
    let buf = "";
    socket.on("data", (d) => {
      buf += d.toString("latin1");
      if (buf.includes("\r\n\r\n")) {
        if (!buf.startsWith("HTTP/1.1 200")) {
          reject(new Error("proxy CONNECT failed: " + buf.split("\r\n")[0]));
          socket.destroy();
          return;
        }
        socket.removeAllListeners("data");
        const secure = tls.connect({
          socket,
          servername: host,
          ALPNProtocols: ["h2"],
        });
        secure.on("secureConnect", () => resolve(secure));
        secure.on("error", reject);
      }
    });
    socket.on("error", reject);
  });
}

async function proverRequest(path, headers, body) {
  const host = "tx-prover.testnet.miden.io";
  const socket = await proxyTunnel(host, 443);
  const session = http2.connect(`https://${host}`, {
    createConnection: () => socket,
  });
  return new Promise((resolve, reject) => {
    const req = session.request({
      ":method": "POST",
      ":path": path,
      "content-type": headers["content-type"] ?? "application/grpc-web+proto",
      "x-grpc-web": "1",
      "content-length": body.length,
    });
    const chunks = [];
    let responseHeaders = {};
    let trailers = {};
    req.on("response", (h) => (responseHeaders = h));
    req.on("trailers", (h) => (trailers = h));
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      session.close();
      resolve({
        status: Number(responseHeaders[":status"] ?? 200),
        headers: { ...responseHeaders, ...trailers },
        body: Buffer.concat(chunks),
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

function midenProxy() {
  return {
    name: "miden-testnet-proxy",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const prefix = Object.keys(TARGETS).find((p) => req.url.startsWith(p));
        const isGrpc = (req.headers["content-type"] ?? "").includes("grpc");
        if (!prefix && !isGrpc) return next();
        const target = prefix
          ? TARGETS[prefix]
          : req.url.includes("NodeService")
            ? TARGETS["/__rpc"]
            : req.url.toLowerCase().includes("prover")
              ? TARGETS["/__prover"]
              : TARGETS["/__transport"];
        const path = prefix ? req.url.slice(prefix.length) : req.url;
        const url = target + path;
        console.log("proxy", req.method, req.url, "->", url);
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const headers = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (["host", "connection", "content-length", "origin", "referer"].includes(k)) continue;
          headers[k] = v;
        }
        try {
          if (target === TARGETS["/__prover"]) {
            const up = await proverRequest(path, headers, body);
            console.log("prover upstream", up.status, JSON.stringify(up.headers), "bytes", up.body.length);
            res.statusCode = up.status;
            for (const [k, v] of Object.entries(up.headers)) {
              if (k.startsWith(":") || ["connection", "transfer-encoding"].includes(k)) continue;
              res.setHeader(k, v);
            }
            if (!res.getHeader("content-type")) {
              res.setHeader("content-type", "application/grpc-web+proto");
            }
            res.end(up.body);
            return;
          }
          const upstream = await fetch(url, {
            method: req.method,
            headers,
            body: body.length ? body : undefined,
          });
          const buf = Buffer.from(await upstream.arrayBuffer());
          res.statusCode = upstream.status;
          upstream.headers.forEach((v, k) => {
            if (["content-encoding", "transfer-encoding", "connection"].includes(k)) return;
            res.setHeader(k, v);
          });
          if (isGrpc && !res.getHeader("content-type")) {
            res.setHeader("content-type", "application/grpc-web+proto");
          }
          res.end(buf);
        } catch (e) {
          console.error("proxy error", url, e.message);
          res.statusCode = 502;
          res.end(String(e.message));
        }
      });
    },
  };
}

export default defineConfig({
  resolve: {
    alias: [{ find: /^@miden-sdk\/miden-sdk$/, replacement: "@miden-sdk/miden-sdk/mt" }],
  },
  plugins: [midenVitePlugin({ crossOriginIsolation: true }), midenProxy()],
  server: { host: "127.0.0.1", port: 5199 },
});
