// Installing yt-dlp: a download that breaks off is never taken for the program, by the bot or by the install script.
import { execFile } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { installYtDlp } from "./yt-stream.js";

const WHOLE = 1_500_000;
let dir: string;
let dest: string;
const files = () => fs.readdirSync(path.dirname(dest)).sort();
/** writes this many bytes, and may break off then */
const gets = (bytes: number, error?: string) => async (_url: string, file: string) => {
  fs.writeFileSync(file, Buffer.alloc(bytes, 1));
  if (error) throw new Error(error);
};
const checked = vi.fn(async (_url: string, _file: string) => undefined);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(tmpdir(), "zaru-ytdlp-"));
  dest = path.join(dir, "bin", "yt-dlp");
  fs.mkdirSync(path.dirname(dest));
  checked.mockReset();
  for (const level of ["info", "warn"] as const) vi.spyOn(logger, level).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the bot", () => {
  it("puts a whole, checked download in place", async () => {
    await installYtDlp(dest, gets(WHOLE), checked);
    expect(files()).toEqual(["yt-dlp"]);
    expect(checked.mock.calls[0]![1]).toBe(`${dest}.part`);
    const again = vi.fn(gets(WHOLE));
    await installYtDlp(dest, again, checked);
    expect(again).not.toHaveBeenCalled();
  });

  it("keeps nothing of one that broke off or isn't the real file, and downloads again next time", async () => {
    await expect(installYtDlp(dest, gets(WHOLE, "connection reset"), checked)).rejects.toThrow("connection reset");
    await expect(installYtDlp(dest, gets(2_000), checked)).rejects.toThrow("cut short");
    checked.mockRejectedValue(new Error("checksum mismatch"));
    await expect(installYtDlp(dest, gets(WHOLE), checked)).rejects.toThrow("checksum mismatch");
    expect(files()).toEqual([]);
  });

  it("replaces what an older version left half downloaded", async () => {
    fs.writeFileSync(dest, Buffer.alloc(50_000));
    await installYtDlp(dest, gets(WHOLE), checked);
    expect(fs.statSync(dest).size).toBe(WHOLE);
  });

  it("copies it when it can't be renamed", async () => {
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    await installYtDlp(dest, gets(WHOLE), checked);
    expect(files()).toEqual(["yt-dlp"]);
  });
});

describe.skipIf(process.platform === "win32")("the install script", () => {
  /** runs a copy of it, so that its bin folder is in the temporary one; `curl` writes this many bytes and ends with this code */
  async function run(bytes: number, code: number): Promise<string> {
    const [scripts, tools] = [path.join(dir, "scripts"), path.join(dir, "tools")];
    for (const folder of [scripts, tools]) fs.mkdirSync(folder, { recursive: true });
    fs.copyFileSync(path.resolve(import.meta.dirname, "../../scripts/install-ytdlp.mjs"), path.join(scripts, "install.mjs"));
    fs.writeFileSync(path.join(tools, "curl"), `#!/bin/sh\nwhile [ "$1" != "-o" ]; do shift; done\nhead -c ${bytes} /dev/zero > "$2"\nexit ${code}\n`, { mode: 0o755 });
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [path.join(scripts, "install.mjs")], { env: { ...process.env, PATH: `${tools}:${process.env.PATH}` } });
    return stdout + stderr;
  }

  it("keeps only a whole download", async () => {
    expect(await run(WHOLE, 18)).toMatch(/bake failed/);
    expect(await run(2_000, 0)).toMatch(/cut short/);
    expect(files()).toEqual([]);
    expect(await run(WHOLE, 0)).toMatch(/baked/);
    expect(files()).toEqual(["yt-dlp"]);
    expect(await run(1, 1)).toBe("");
  });
});
