"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ENTROPY = Buffer.from("AI Meeting Room ChatGPT credential storage v1", "utf8");
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json",
  "$bytes = [Convert]::FromBase64String([string]$payload.data)",
  "$entropy = [System.Text.Encoding]::UTF8.GetBytes('AI Meeting Room ChatGPT credential storage v1')",
  "if ([string]$payload.operation -eq 'encrypt') {",
  "  $result = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "} elseif ([string]$payload.operation -eq 'decrypt') {",
  "  $result = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "} else { throw 'Unsupported DPAPI operation.' }",
  "[Console]::Out.Write([Convert]::ToBase64String($result))"
].join("\r\n");

const ENCODED_SCRIPT = Buffer.from(SCRIPT, "utf16le").toString("base64");
const POWERSHELL = path.join(
  process.env.WINDIR || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe"
);

function runDpapi(operation, value) {
  if (process.platform !== "win32") {
    return Promise.reject(new Error("ChatGPT credential storage currently requires Windows DPAPI."));
  }

  return new Promise((resolve, reject) => {
    const child = spawn(POWERSHELL, [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      ENCODED_SCRIPT
    ], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("Windows credential encryption timed out."));
    }, 15000);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (stdout.length > 2_000_000) {
        child.kill();
        finish(new Error("Windows credential encryption returned an oversized result."));
      }
    });
    child.stderr.on("data", chunk => {
      stderr += chunk;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.once("error", () => finish(new Error("Could not start Windows PowerShell for credential protection.")));
    child.once("close", code => {
      if (code !== 0) {
        finish(new Error("Windows DPAPI could not protect or unlock the ChatGPT credentials. Check the current Windows account and PowerShell availability."));
        return;
      }
      const result = stdout.trim();
      if (!result || !/^[A-Za-z0-9+/]+={0,2}$/.test(result)) {
        finish(new Error("Windows DPAPI returned an invalid encrypted result."));
        return;
      }
      finish(null, Buffer.from(result, "base64"));
    });

    try {
      child.stdin.end(JSON.stringify({
        operation,
        data: Buffer.from(value).toString("base64")
      }), "utf8");
    } catch {
      child.kill();
      finish(new Error("Could not send the credential payload to Windows DPAPI."));
    }
  });
}

function createWindowsDpapiEncryption() {
  return {
    id: "windows-dpapi-current-user-v1",
    isAvailable() {
      return process.platform === "win32" && fs.existsSync(POWERSHELL);
    },
    async encrypt(plaintext) {
      const encrypted = await runDpapi("encrypt", Buffer.from(String(plaintext), "utf8"));
      return new Uint8Array(encrypted);
    },
    async decrypt(ciphertext) {
      const decrypted = await runDpapi("decrypt", Buffer.from(ciphertext));
      return decrypted.toString("utf8");
    }
  };
}

module.exports = { createWindowsDpapiEncryption };
