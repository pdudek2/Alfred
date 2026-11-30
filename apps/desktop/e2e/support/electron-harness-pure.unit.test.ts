import { describe, expect, it } from "vitest";
import {
  hasExpectedConnectionRefusedSources,
  isAllowedElectronMainOutput,
  isAllowedElectronWarning,
  isPgrepNoChildren,
} from "./electron-harness-pure";

const canonicalCspWarning = `%cElectron Security Warning (Insecure Content-Security-Policy) font-weight: bold;
This renderer process has either no Content Security Policy set or a policy with "unsafe-eval" enabled. This exposes users of
this app to unnecessary security risks.

For more information and help, consult
https://electronjs.org/docs/tutorial/security.
This warning will not show up
once the app is packaged.`;

describe("Electron harness pure guards", () => {
  it("allows only the normalized canonical Electron 42 CSP warning", () => {
    expect(isAllowedElectronWarning(canonicalCspWarning)).toBe(true);
    expect(isAllowedElectronWarning(`${canonicalCspWarning} attacker-controlled suffix`)).toBe(false);
    expect(isAllowedElectronWarning("Electron Security Warning (Insecure Content-Security-Policy)")).toBe(false);
  });

  it("treats only pgrep exit code 1 as no descendants", () => {
    expect(isPgrepNoChildren({ code: 1 })).toBe(true);
    expect(isPgrepNoChildren({ code: "ENOENT" })).toBe(false);
    expect(isPgrepNoChildren({ code: 2 })).toBe(false);
    expect(isPgrepNoChildren(new Error("permission denied"))).toBe(false);
  });

  it("requires the renderer refusal and accepts Electron's optional matching main log", () => {
    expect(hasExpectedConnectionRefusedSources(["renderer"])).toBe(true);
    expect(hasExpectedConnectionRefusedSources(["renderer", "main-stderr"])).toBe(true);
    expect(hasExpectedConnectionRefusedSources(["main-stderr"])).toBe(false);
    expect(hasExpectedConnectionRefusedSources(["renderer", "renderer"])).toBe(false);
    expect(hasExpectedConnectionRefusedSources(["renderer", "main-stderr", "main-stderr"])).toBe(false);
  });

  it("allows only Playwright's exact inspector shutdown message from Electron main", () => {
    const inspectorShutdown = `Debugger ending on ws://127.0.0.1:62487/b3c0e65a-f123-47df-9774-6c8a4d671ebd
For help, see: https://nodejs.org/learn/getting-started/debugging
`;
    expect(isAllowedElectronMainOutput("main-stderr", inspectorShutdown)).toBe(true);
    expect(isAllowedElectronMainOutput("main-stderr", "Waiting for the debugger to disconnect...\n")).toBe(true);
    expect(isAllowedElectronMainOutput("main-stdout", inspectorShutdown)).toBe(false);
    expect(isAllowedElectronMainOutput("main-stderr", `${inspectorShutdown}unexpected output`)).toBe(false);
    expect(
      isAllowedElectronMainOutput(
        "main-stderr",
        inspectorShutdown.replace("b3c0e65a-f123-47df-9774-6c8a4d671ebd", "b3c0e65a-f123"),
      ),
    ).toBe(false);
    expect(isAllowedElectronMainOutput("main-stderr", "Debugger ending on ws://attacker.example/abc")).toBe(false);
    // Electron main can write the two lines as two stderr chunks.
    const [ending, help] = inspectorShutdown.split(/(?<=\n)/);
    expect(isAllowedElectronMainOutput("main-stderr", ending!)).toBe(true);
    expect(isAllowedElectronMainOutput("main-stderr", help!)).toBe(true);
    expect(isAllowedElectronMainOutput("main-stderr", `${help}unexpected output`)).toBe(false);
  });

  it("allows a page frame's CSP refusing a load, and nothing appended to it", () => {
    const refused = "(node:92788) electron: Failed to load URL: http://127.0.0.1:57978/frame with error: ERR_BLOCKED_BY_CSP\n";
    const hint = "(Use `Electron --trace-warnings ...` to show where the warning was created)\n";
    expect(isAllowedElectronMainOutput("main-stderr", refused)).toBe(true);
    expect(isAllowedElectronMainOutput("main-stderr", `${refused}${hint}`)).toBe(true);
    expect(isAllowedElectronMainOutput("main-stderr", refused.replace("ERR_BLOCKED_BY_CSP", "ERR_FAILED"))).toBe(false);
    expect(isAllowedElectronMainOutput("main-stderr", `${refused}unexpected output`)).toBe(false);
  });

  it("allows one or more canonical macOS backupd XPC lines from Electron main stderr", () => {
    const firstXpcLine =
      "2026-07-11 00:09:16.142 Electron Helper[3532:12612] XPC error for connection com.apple.backupd.sandbox.xpc: Connection invalid";
    const secondXpcLine =
      "2026-07-11 00:09:17.004 Electron Helper[91:7] XPC error for connection com.apple.backupd.sandbox.xpc: Connection invalid";

    expect(isAllowedElectronMainOutput("main-stderr", firstXpcLine)).toBe(true);
    expect(isAllowedElectronMainOutput("main-stderr", `${firstXpcLine}\n`)).toBe(true);
    expect(isAllowedElectronMainOutput("main-stderr", `${firstXpcLine}\n${secondXpcLine}\n`)).toBe(true);
    expect(isAllowedElectronMainOutput("main-stderr", `${firstXpcLine}\r\n${secondXpcLine}\r\n`)).toBe(true);
  });

  it("allows Chromium's shared-image lines from a closing window and nothing appended to them", () => {
    const line = (time: string) =>
      `[71316:1024/${time}:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:253] SharedImageManager::ProduceSkia: Trying to Produce a Skia representation from a non-existent mailbox.`;

    expect(isAllowedElectronMainOutput("main-stderr", line("202231.445504"))).toBe(true);
    expect(isAllowedElectronMainOutput("main-stderr", `${line("202231.445504")}\n${line("202231.445801")}\n`)).toBe(true);
    expect(isAllowedElectronMainOutput("main-stdout", line("202231.445504"))).toBe(false);
    expect(isAllowedElectronMainOutput("main-stderr", `${line("202231.445504")}\nTypeError: boom`)).toBe(false);
  });

  it("rejects non-canonical or mixed macOS XPC output", () => {
    const canonicalXpcLine =
      "2026-07-11 00:09:16.142 Electron Helper[3532:12612] XPC error for connection com.apple.backupd.sandbox.xpc: Connection invalid";

    expect(isAllowedElectronMainOutput("main-stdout", canonicalXpcLine)).toBe(false);
    expect(isAllowedElectronMainOutput("main-stderr", `${canonicalXpcLine} attacker-controlled suffix`)).toBe(false);
    expect(
      isAllowedElectronMainOutput(
        "main-stderr",
        canonicalXpcLine.replace("com.apple.backupd.sandbox.xpc", "com.apple.malwared.xpc"),
      ),
    ).toBe(false);
    expect(
      isAllowedElectronMainOutput(
        "main-stderr",
        canonicalXpcLine.replace("Connection invalid", "Connection interrupted"),
      ),
    ).toBe(false);
    expect(
      isAllowedElectronMainOutput(
        "main-stderr",
        canonicalXpcLine.replace("Electron Helper[3532:12612]", "Electron Helper"),
      ),
    ).toBe(false);
    expect(isAllowedElectronMainOutput("main-stderr", `${canonicalXpcLine}\nunexpected output\n`)).toBe(false);
  });
});
