"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var terminalHub_exports = {};
__export(terminalHub_exports, {
  getTerminalSession: () => getTerminalSession,
  killTerminalSession: () => killTerminalSession,
  spawnTerminalSession: () => spawnTerminalSession,
  terminalPush: () => terminalPush,
  terminalSessions: () => terminalSessions,
  writeTerminalSession: () => writeTerminalSession
});
module.exports = __toCommonJS(terminalHub_exports);
var path = __toESM(require("path"), 1);
var crypto = __toESM(require("crypto"), 1);
var cp = __toESM(require("child_process"), 1);
var fs = __toESM(require("fs"), 1);
const __termSessions = /* @__PURE__ */ new Map();
function terminalSessions() {
  return [...__termSessions.values()];
}
function getTerminalSession(id) {
  return __termSessions.get(String(id || ""));
}
function terminalPush(sess, chunk) {
  sess.buf += String(chunk);
  if (sess.buf.length > 5 * 1024 * 1024) sess.buf = sess.buf.slice(sess.buf.length - 2 * 1024 * 1024);
  for (const r of sess.streams) {
    try {
      r.write("data: " + JSON.stringify({ type: "data", offset: sess.buf.length, chunk: String(chunk) }) + "\n\n");
    } catch {
    }
  }
}
function wrapperPath(dataDir) {
  return path.join(dataDir, "terminal-wrapper.sh");
}
function spawnTerminalSession(cwd, dataDir, platform, maxSessions = 0) {
  if (maxSessions > 0 && __termSessions.size >= maxSessions) return null;
  const wp = wrapperPath(dataDir);
  let proc;
  if (platform === "win32") {
    proc = cp.spawn("powershell.exe", ["-NoExit", "-NoProfile"], { cwd, env: { ...process.env, TERM: "dumb" }, stdio: ["pipe", "pipe", "pipe"] });
  } else {
    const wrapperBody = [
      "#!/bin/sh",
      "# \u5DE8\u5929agent \u8FDC\u7A0B\u7EC8\u7AEF wrapper\uFF08\u9759\u6001\u5185\u5BB9\uFF0C\u7531 serve \u5199\u5165\uFF1B\u52FF\u624B\u6539\uFF09",
      "export PS1='jt> '",
      "exec sh -i",
      ""
    ].join("\n");
    try {
      fs.writeFileSync(wp, wrapperBody, { mode: 493, flag: "wx" });
    } catch (e) {
      if (e.code !== "EEXIST") {
        try {
          if (fs.existsSync(wp) && fs.readFileSync(wp, "utf-8") !== wrapperBody) {
            fs.writeFileSync(wp, wrapperBody, { mode: 493 });
          }
        } catch {
        }
      }
    }
    const useWrapper = fs.existsSync(wp);
    proc = useWrapper ? cp.spawn("sh", [wp], { cwd, env: { ...process.env, TERM: "dumb" }, stdio: ["pipe", "pipe", "pipe"] }) : cp.spawn("sh", ["-i"], { cwd, env: { ...process.env, TERM: "dumb" }, stdio: ["pipe", "pipe", "pipe"] });
  }
  const id = "t" + crypto.randomBytes(4).toString("hex");
  const sess = { id, proc, buf: "", closed: false, lastAt: Date.now(), streams: /* @__PURE__ */ new Set(), cwd };
  __termSessions.set(id, sess);
  if (proc.stdout) proc.stdout.on("data", (c) => terminalPush(sess, c));
  if (proc.stderr) proc.stderr.on("data", (c) => terminalPush(sess, c));
  proc.on("error", (e) => {
    try {
      terminalPush(sess, `
[spawn error] ${e.message}
`);
    } catch {
    }
  });
  proc.on("close", () => {
    sess.closed = true;
    for (const r of sess.streams) {
      try {
        r.write("data: " + JSON.stringify({ type: "exit" }) + "\n\n");
      } catch {
      }
    }
    try {
      sess.proc.stdin?.end();
    } catch {
    }
  });
  return sess;
}
function writeTerminalSession(sess, data) {
  if (sess.closed || !sess.proc.stdin) return false;
  try {
    sess.proc.stdin.write(data);
    sess.lastAt = Date.now();
    return true;
  } catch {
    return false;
  }
}
function killTerminalSession(id) {
  const s = getTerminalSession(id);
  if (!s) return false;
  try {
    s.proc.kill("SIGKILL");
  } catch {
  }
  __termSessions.delete(String(id || ""));
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of __termSessions) {
    if (now - s.lastAt > 30 * 60 * 1e3) killTerminalSession(id);
  }
}, 60 * 1e3).unref?.();
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  getTerminalSession,
  killTerminalSession,
  spawnTerminalSession,
  terminalPush,
  terminalSessions,
  writeTerminalSession
});
