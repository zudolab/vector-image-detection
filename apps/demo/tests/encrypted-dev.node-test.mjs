import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = fileURLToPath(new URL("../", import.meta.url));
const launcher = path.join(root, "scripts/dev-worker-encrypted.mjs");
const password = "demo-profile-test-p@ss + &= $";
const cookie = "demo-profile-test-cookie=";
const ambientPassword = "ambient-demo-profile-test-password";

function httpsRequest(port, route, { password, cookie } = {}) {
  const body = password === undefined ? undefined : new URLSearchParams({ password }).toString();
  const headers = cookie ? { Cookie: cookie } : {};
  if (body) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    headers["Content-Length"] = Buffer.byteLength(body);
  }
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path: route,
        method: body ? "POST" : "GET",
        headers,
        rejectUnauthorized: false,
      },
      (res) => {
        res.resume();
        res.once("end", () => resolve(res));
        res.once("error", reject);
      },
    );
    req.setTimeout(2_000, () => req.destroy(new Error("Local Worker request timed out.")));
    req.once("error", reject);
    req.end(body);
  });
}

test(
  "encrypted local profile fails closed and serves the real demo Worker",
  {
    skip: !process.getuid,
    timeout: 45_000,
  },
  async (t) => {
    const configHome = await mkdtemp(path.join(tmpdir(), "vid-demo-profile-"));
    t.after(() => rm(configHome, { recursive: true, force: true }));
    const directory = path.join(configHome, "vector-image-detection");
    const profile = path.join(directory, ".env.demo-local");
    const keys = path.join(directory, ".env.keys");
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: configHome,
      AUTH_PASSWORD: ambientPassword,
      AUTH_PASS_COOKIE: "ambient-cookie",
      DOTENV_PRIVATE_KEY_DEMO_LOCAL: "ambient-key",
      APP_ENV: "production",
      PUBLIC_WRITES_ENABLED: "true",
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
      CLOUDFLARE_INCLUDE_PROCESS_ENV: "true",
    };
    function run(args = [], input) {
      return spawnSync(process.execPath, [launcher, ...args], {
        cwd: configHome,
        env,
        encoding: "utf8",
        input,
        timeout: 3_000,
      });
    }
    function rejected(pattern, args) {
      const result = run(args);
      assert.equal(result.status, 1, result.error?.message);
      assert.match(result.stderr, pattern);
      assert.ok(!result.stderr.includes(password) && !result.stderr.includes(cookie));
    }
    rejected(/profile or key is missing/);
    rejected(/Use --init/, ["--env", "production"]);
    rejected(/Use --init/, ["--config", "wrangler.production.jsonc"]);

    assert.equal(run(["--init"], `${password}\n${cookie}\n`).status, 0);
    assert.equal(run(["--init"], `${password}\n${cookie}\n`).status, 1);
    const sealed = await readFile(profile, "utf8");
    const key = await readFile(keys, "utf8");
    assert.ok(!sealed.includes(password) && !sealed.includes(cookie));
    assert.ok(!sealed.includes("DOTENV_PRIVATE_KEY"));
    await chmod(keys, 0o644);
    rejected(/owner-only/);
    await chmod(keys, 0o600);
    await writeFile(keys, "DOTENV_PRIVATE_KEY_DEMO_LOCAL=bad\n");
    rejected(/invalid DOTENV_PRIVATE_KEY_DEMO_LOCAL/);
    await writeFile(keys, key.replace("DEMO_LOCAL", "PRODUCTION"));
    rejected(/unexpected/);
    await writeFile(keys, `DOTENV_PRIVATE_KEY_DEMO_LOCAL=${"1".repeat(64)}\n`);
    rejected(/matching key/);
    await writeFile(keys, key);

    const invalidProfiles = [
      [sealed.replace("DEMO_LOCAL", "PRODUCTION"), /unexpected/],
      [sealed.replace(/^AUTH_PASSWORD=.*$/m, "AUTH_PASSWORD=plaintext"), /invalid AUTH_PASSWORD/],
      [sealed.replace(/^AUTH_PASSWORD=.*$/m, 'AUTH_PASSWORD="encrypted:AAAA"'), /matching key/],
      [sealed.replace(/^AUTH_PASSWORD=.*\n/m, ""), /missing required records/],
      [`${sealed}AUTH_PASSWORD=duplicate\n`, /duplicate/],
      [`${sealed}PUBLIC_WRITES_ENABLED=true\n`, /unexpected/],
    ];
    for (const [text, error] of invalidProfiles) {
      await writeFile(profile, text);
      rejected(error);
    }
    await writeFile(profile, sealed);

    const portReservation = createServer().listen(0, "127.0.0.1");
    await once(portReservation, "listening");
    const { port } = portReservation.address();
    await new Promise((resolve) => portReservation.close(resolve));
    const worker = spawn(process.execPath, [launcher, "--port", String(port)], {
      cwd: configHome,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(worker, "close");
    let logs = "";
    worker.stdout.on("data", (chunk) => {
      logs += chunk;
    });
    worker.stderr.on("data", (chunk) => {
      logs += chunk;
    });
    try {
      const deadline = Date.now() + 25_000;
      while (!logs.includes("Ready on https://")) {
        if (worker.exitCode !== null || Date.now() >= deadline) {
          assert.fail("Encrypted Worker failed to start.");
        }
        await delay(100);
      }
      assert.equal((await httpsRequest(port, "/")).statusCode, 401);
      const wrong = await httpsRequest(port, "/__auth", { password: ambientPassword });
      assert.equal(wrong.statusCode, 401);
      const login = await httpsRequest(port, "/__auth", { password });
      assert.equal(login.statusCode, 302);
      const session = login.headers["set-cookie"]?.[0]?.split(";")[0];
      assert.ok(session === `vid_demo_pass=${cookie}`);
      assert.equal((await httpsRequest(port, "/", { cookie: session })).statusCode, 200);
      const readiness = await httpsRequest(port, "/api/v1/operator/readiness");
      assert.equal(readiness.statusCode, 401);
    } finally {
      worker.kill("SIGTERM");
      await exited;
    }
    const files = await readdir(directory, { recursive: true, withFileTypes: true });
    for (const entry of files) {
      if (!entry.isFile() || entry.name === ".env.demo-local" || entry.name === ".env.keys")
        continue;
      logs += await readFile(path.join(entry.parentPath, entry.name), "utf8");
    }
    for (const value of [password, cookie, ambientPassword, "ambient-key"]) {
      assert.ok(!logs.includes(value), "Worker diagnostics contained a credential");
    }
    assert.equal(await readFile(profile, "utf8"), sealed);
    assert.equal(await readFile(keys, "utf8"), key);
  },
);
