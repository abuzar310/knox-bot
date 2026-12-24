import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const botRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dest = path.join(botRoot, "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
const urls =
  process.platform === "win32"
    ? ["https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"]
    : [
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux",
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp",
      ];

/** the smallest yt-dlp is about 3 MB: anything under this is a download that broke off, or a web page */
const MIN_BYTES = 1_000_000;
const looksWhole = (file) => fs.existsSync(file) && fs.statSync(file).size >= MIN_BYTES;

if (looksWhole(dest)) {
  process.exit(0);
}

fs.mkdirSync(path.dirname(dest), { recursive: true });

/** a finished download takes its place in one step; where Windows refuses the rename, as a copy */
function putInPlace(part) {
  try {
    fs.renameSync(part, dest);
  } catch {
    try {
      fs.copyFileSync(part, dest);
    } catch (error) {
      fs.rmSync(dest, { force: true });
      throw error;
    }
  }
}

function curl(url, file) {
  return new Promise((resolve, reject) => {
    const child = spawn("curl", ["-fsSL", "--retry", "3", "--retry-delay", "2", "-A", "knox-bot", "-o", file, url], {
      stdio: "inherit",
    });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`curl ${code}`))));
    child.on("error", reject);
  });
}

const part = `${dest}.part`;
let ok = false;
for (const url of urls) {
  try {
    await curl(url, part);
    if (!looksWhole(part)) throw new Error("the download was cut short");
    putInPlace(part);
    try {
      fs.chmodSync(dest, 0o755);
    } catch {
      /* Windows */
    }
    console.log(`yt-dlp baked (${fs.statSync(dest).size} bytes)`);
    ok = true;
    break;
  } catch (error) {
    console.warn(`yt-dlp bake skipped for ${url}: ${error instanceof Error ? error.message : error}`);
  } finally {
    fs.rmSync(part, { force: true });
  }
}

if (!ok) {
  console.warn("yt-dlp bake failed; runtime download will retry");
}
