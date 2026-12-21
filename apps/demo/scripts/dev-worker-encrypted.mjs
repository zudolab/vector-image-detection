import dotenvx from "@dotenvx/primitives";
import { spawn } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { lstat, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { devNull, homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
const profileName = ".env.demo-local";
const keyFileName = ".env.keys";
const publicKeyName = "DOTENV_PUBLIC_KEY_DEMO_LOCAL";
const privateKeyName = "DOTENV_PRIVATE_KEY_DEMO_LOCAL";
const authNames = ["AUTH_PASSWORD", "AUTH_PASS_COOKIE"];
const publicKeyPattern = /^(02|03)[0-9a-f]{64}$/i;
const privateKeyPattern = /^[0-9a-f]{64}$/i;
const ciphertextPattern = /^encrypted:[A-Za-z0-9+/]+={0,2}$/;

class ProfileError extends Error {}

async function profileDirectory(init) {
  if (!process.getuid)
    throw new ProfileError("Use a POSIX environment with owner-only file modes.");
  const configHome = process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config");
  if (!path.isAbsolute(configHome)) throw new ProfileError("XDG_CONFIG_HOME must be absolute.");
  const directory = path.join(await realpath(configHome), "vector-image-detection");
  const relative = path.relative(await realpath(rootDir), directory);
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) {
    throw new ProfileError("Use a config directory outside the checkout.");
  }
  if (init) return directory;
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw new ProfileError(
      "The vector-image-detection config directory must be owned by you with mode 700.",
    );
  }
  return directory;
}

async function readRecords(directory, filename, fields) {
  const file = await open(
    path.join(directory, filename),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid() ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 32_768
    ) {
      throw new ProfileError(`${filename} must be an owner-only regular file with mode 600.`);
    }
    const records = new Map();
    for (const line of (await file.readFile("utf8")).split(/\r?\n/)) {
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      const match = /^([A-Z_]+)=(?:"([^"]*)"|'([^']*)'|([^\s"']+))$/.exec(line);
      if (!match || !fields.has(match[1]) || records.has(match[1])) {
        throw new ProfileError(`${filename} has an unexpected, duplicate, or malformed record.`);
      }
      const value = match[2] ?? match[3] ?? match[4];
      if (!fields.get(match[1]).test(value)) {
        throw new ProfileError(`${filename} has an invalid ${match[1]} record.`);
      }
      records.set(match[1], value);
    }
    if (records.size !== fields.size)
      throw new ProfileError(`${filename} is missing required records.`);
    return records;
  } finally {
    await file.close();
  }
}

function validateAuth(password, cookie) {
  const form = new URLSearchParams({ password });
  if (!password?.trim() || /[\x00-\x1f\x7f]/.test(password) || form.toString().length > 3_900) {
    throw new ProfileError("AUTH_PASSWORD must be a nonempty, single-line login value.");
  }
  // Match the demo gate's RFC 6265 cookie-octet rule.
  if (
    !/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(cookie ?? "") ||
    cookie.length > 3_000
  ) {
    throw new ProfileError("AUTH_PASS_COOKIE must be a nonempty, header-safe cookie value.");
  }
}

async function initProfile(directory) {
  const [password, cookie, ...extra] = readFileSync(0, "utf8")
    .replace(/\r?\n$/, "")
    .split(/\r?\n/);
  if (extra.length) throw new ProfileError("Pass exactly two lines on stdin, password first.");
  validateAuth(password, cookie);
  const { privateKey, publicKey } = dotenvx.keypair();
  const body = [
    `${publicKeyName}="${publicKey}"`,
    `${authNames[0]}="${dotenvx.encrypt(publicKey, password)}"`,
    `${authNames[1]}="${dotenvx.encrypt(publicKey, cookie)}"`,
  ].join("\n");
  const options = { mode: 0o600, flag: "wx" };
  const staging = await mkdtemp(path.join(path.dirname(directory), ".vector-image-detection-"));
  try {
    await writeFile(
      path.join(staging, keyFileName),
      `${privateKeyName}="${privateKey}"\n`,
      options,
    );
    await writeFile(path.join(staging, profileName), `${body}\n`, options);
    await rename(staging, directory);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log("Created .env.demo-local and .env.keys in the local config directory.");
}

async function loadAuth(directory) {
  const profile = await readRecords(
    directory,
    profileName,
    new Map([
      [publicKeyName, publicKeyPattern],
      ...authNames.map((name) => [name, ciphertextPattern]),
    ]),
  );
  const keys = await readRecords(
    directory,
    keyFileName,
    new Map([[privateKeyName, privateKeyPattern]]),
  );
  const privateKey = keys.get(privateKeyName);
  let auth;
  try {
    if (dotenvx.derive(privateKey).toLowerCase() !== profile.get(publicKeyName).toLowerCase()) {
      throw new Error();
    }
    auth = Object.fromEntries(
      authNames.map((name) => [name, dotenvx.decrypt(privateKey, profile.get(name))]),
    );
  } catch {
    throw new ProfileError("Could not decrypt the demo-local profile with its matching key.");
  }
  validateAuth(auth.AUTH_PASSWORD, auth.AUTH_PASS_COOKIE);
  return auth;
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: { init: { type: "boolean" }, port: { type: "string", default: "8787" } },
    }));
    if (!/^[0-9]{1,5}$/.test(values.port) || +values.port < 1 || +values.port > 65535)
      throw new Error();
  } catch {
    throw new ProfileError("Use --init or an optional --port between 1 and 65535.");
  }
  const directory = await profileDirectory(values.init);
  if (values.init) return initProfile(directory);
  const auth = await loadAuth(directory);
  const require = createRequire(import.meta.url);
  const wrangler = path.join(
    path.dirname(require.resolve("wrangler/package.json")),
    "bin/wrangler.js",
  );
  const child = spawn(
    process.execPath,
    [
      wrangler,
      "dev",
      "--config",
      "wrangler.jsonc",
      "--local",
      // An explicit empty env input bypasses both Wrangler's dotenv discovery and .dev.vars.
      "--env-file",
      devNull,
      "--ip",
      "127.0.0.1",
      "--local-protocol",
      "https",
      "--port",
      values.port,
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: appDir,
      env: {
        HOME: homedir(),
        PATH: process.env.PATH,
        XDG_CONFIG_HOME: directory,
        CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true",
        WRANGLER_WRITE_LOGS: "false",
        WRANGLER_SEND_METRICS: "false",
        ...auth,
      },
      stdio: "inherit",
    },
  );
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
  child.once("error", () => {
    console.error("Could not start the local demo Worker.");
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

try {
  await main();
} catch (error) {
  const message =
    error instanceof ProfileError
      ? error.message
      : ({
          ENOENT: "The demo-local profile or key is missing. See the demo README for setup.",
          EEXIST:
            "A profile or key already exists. Move the existing pair aside before initializing.",
          ENOTEMPTY: "A profile directory already exists. Move it aside before initializing.",
        }[error.code] ?? "Could not access the demo-local profile or key.");
  console.error(message);
  process.exitCode = 1;
}
