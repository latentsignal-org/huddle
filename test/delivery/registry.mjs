// A registry small enough to read: it accepts `npm publish` for one package and
// serves the packument and tarball back. Everything else is 404, so a run that
// needs any package the tarball does not bundle fails loudly.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

export function startRegistry() {
  const packuments = new Map();
  const tarballs = new Map();
  const requests = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://registry.local");
    const name = decodeURIComponent(url.pathname.slice(1));
    requests.push(`${req.method} ${decodeURIComponent(url.pathname)}`);
    const send = (status, body, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(type === "application/json" ? JSON.stringify(body) : body);
    };

    if (req.method === "PUT") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const origin = `http://${req.headers.host}`;
        const doc = packuments.get(name) ?? { _id: name, name, "dist-tags": {}, versions: {}, time: {} };
        for (const [version, manifest] of Object.entries(body.versions ?? {})) {
          const file = `${name.split("/").pop()}-${version}.tgz`;
          const attachment = Object.values(body._attachments ?? {})[0];
          tarballs.set(`${name}/-/${file}`, Buffer.from(attachment.data, "base64"));
          manifest.dist = { ...manifest.dist, tarball: `${origin}/${name}/-/${file}` };
          doc.versions[version] = manifest;
          // An old date, so a client's minimum-release-age policy does not apply.
          doc.time[version] = "2026-01-01T00:00:00.000Z";
        }
        doc.time.created ??= "2026-01-01T00:00:00.000Z";
        doc.time.modified = "2026-01-01T00:00:00.000Z";
        Object.assign(doc["dist-tags"], body["dist-tags"] ?? {});
        packuments.set(name, doc);
        send(201, { ok: true });
      });
      return;
    }
    if (req.method === "GET" && name === "-/requests") return send(200, requests);
    if (req.method === "GET" && tarballs.has(name)) return send(200, tarballs.get(name), "application/octet-stream");
    if (req.method === "GET" && packuments.has(name)) return send(200, packuments.get(name));
    send(404, { error: "not found: " + name });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/`,
        host: `127.0.0.1:${port}`,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

/**
 * Runs the registry in its own process, so a caller that blocks on
 * spawnSync (npm publish, npx) can still be answered.
 */
export function spawnRegistry() {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", (line) => {
      const { url, host } = JSON.parse(line.toString());
      resolve({
        url,
        host,
        requests: async () => (await fetch(url + "-/requests")).json(),
        close: () => child.kill("SIGTERM"),
      });
    });
  });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { url, host } = await startRegistry();
  console.log(JSON.stringify({ url, host }));
}
