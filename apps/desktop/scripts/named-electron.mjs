import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const ICON = fileURLToPath(new URL("../assets/alfred-icon.icns", import.meta.url));

/**
 * Electron under Alfred's own name, in `directory`; returns its executable.
 * macOS refuses notifications from the stock com.github.Electron bundle and from an app LaunchServices does not know.
 */
export function namedElectron(electron, { name, identifier, directory }) {
  if (process.platform !== "darwin") return electron;
  const source = path.resolve(electron, "../../..");
  const target = path.join(directory, `${name}.app`);
  const executable = path.join(target, "Contents", "MacOS", path.basename(electron));
  const stampPath = path.join(directory, `${name}.json`);
  const stamp = JSON.stringify({ identifier, version: plistValue(source, "CFBundleVersion") });
  if (!existsSync(executable) || !existsSync(stampPath) || readFileSync(stampPath, "utf8") !== stamp) {
    const staging = path.join(directory, `.${process.pid}.app`);
    mkdirSync(directory, { recursive: true });
    rmSync(stampPath, { force: true });
    try {
      run("/bin/cp", ["-Rc", source, staging]);
      const plist = path.join(staging, "Contents", "Info.plist");
      for (const [key, value] of [["CFBundleIdentifier", identifier], ["CFBundleName", name], ["CFBundleDisplayName", name]]) {
        run("/usr/bin/plutil", ["-replace", key, "-string", value, plist]);
      }
      copyFileSync(ICON, path.join(staging, "Contents", "Resources", "electron.icns"));
      run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", staging]);
      rmSync(target, { recursive: true, force: true });
      renameSync(staging, target);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    writeFileSync(stampPath, stamp);
  }
  run(LSREGISTER, ["-f", target]);
  return executable;
}

function plistValue(app, key) {
  return run("/usr/bin/plutil", ["-extract", key, "raw", path.join(app, "Contents", "Info.plist")]).trim();
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed: ${result.stderr || result.error?.message}`);
  return result.stdout;
}
