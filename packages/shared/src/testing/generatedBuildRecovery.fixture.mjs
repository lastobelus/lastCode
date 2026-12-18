import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeModule from "node:module";
import {
  createGeneratedBuildStage,
  inspectGeneratedBuildOwnership,
} from "../generatedBuildOwnership.ts";

const [cwd, root, operation, fault, serializedFiles = "{}"] = NodeProcess.argv.slice(2);
const send = (message) => NodeProcess.send(message);
const fs = (await import("node:fs")).default;
const prepared = (target) => String(target).includes(`${NodePath.sep}.t3-build-publication-`);
const isPendingJournal = (target) => String(target).endsWith(".json.pending");
const output = NodePath.join(cwd, root);
const noSpace = () =>
  Object.assign(new Error(`Injected ENOSPC during ${fault}`), { code: "ENOSPC" });
let hits = 0;
let stage;

// Count every match and trigger the fault on the first.
const recordMatchingHit = (matches) => matches && hits++ === 0;

const installsPreparedFile = (source, destination) =>
  prepared(source) && String(destination).startsWith(`${output}${NodePath.sep}`);

const pauseAfterInstall = (source, destination) => {
  if (!recordMatchingHit(fault === "death" && installsPreparedFile(source, destination))) return;

  send({ kind: "installed", path: NodePath.relative(output, destination) });
  NodeProcess.stdin._handle.setBlocking(true);
  const command = Buffer.alloc(1);
  if (NodeFS.readSync(0, command, 0, 1, null) !== 1)
    throw new Error("Missing publication resume command");
};

const installCopyFault = (write) => {
  if (!["copy", "partial-write"].includes(fault)) return;

  const copy = fs.copyFileSync;
  let copies = 0;
  fs.copyFileSync = (source, destination, flags) => {
    if (prepared(destination) && ++copies === 2) {
      hits++;
      if (fault === "partial-write") write(destination, "partial", { flag: "wx" });
      throw noSpace();
    }
    return copy(source, destination, flags);
  };
};

const installFault = () => {
  const chmod = fs.chmodSync;
  const read = fs.readFileSync;
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  installCopyFault(write);
  fs.chmodSync = (target, mode) => {
    if (recordMatchingHit(prepared(target) && fault === "chmod")) throw noSpace();
    return chmod(target, mode);
  };
  fs.readFileSync = (target, ...options) => {
    if (recordMatchingHit(prepared(target) && fault === "hash")) throw noSpace();
    return read(target, ...options);
  };
  fs.writeFileSync = (target, ...options) => {
    if (
      recordMatchingHit(
        ["ledger-write", "ledger-partial-write", "watch-ledger"].includes(fault) &&
          /^t3-build-[a-f0-9]{64}\.json\.[a-f0-9-]{36}\.tmp$/.test(
            NodePath.basename(String(target)),
          ),
      )
    ) {
      if (fault === "ledger-partial-write") write(target, "partial record", { flag: "wx" });
      throw noSpace();
    }
    return write(target, ...options);
  };
  const commitsPendingJournal = (source, destination) =>
    isPendingJournal(destination) && JSON.parse(read(source, "utf8")).phase === "committed";
  fs.renameSync = (source, destination) => {
    // Simulate a repository whose Git metadata is on another filesystem. A
    // verified replacement must be staged beside its destination parent.
    if (
      installsPreparedFile(source, destination) &&
      NodePath.dirname(NodePath.dirname(String(source))) !== NodePath.dirname(String(destination))
    )
      throw Object.assign(new Error("Publication crossed a filesystem boundary"), {
        code: "EXDEV",
      });
    if (recordMatchingHit(fault === "commit-journal" && commitsPendingJournal(source, destination)))
      throw noSpace();
    const result = rename(source, destination);
    pauseAfterInstall(source, destination);
    return result;
  };
  fs.unlinkSync = (target) => {
    if (recordMatchingHit(fault === "remove-journal" && isPendingJournal(target))) throw noSpace();
    return unlink(target);
  };
  NodeModule.syncBuiltinESMExports();
};

try {
  if (operation === "recover" && fault === "device-change") {
    const lstat = fs.lstatSync;
    fs.lstatSync = (target, ...options) => {
      const stat = lstat(target, ...options);
      if (target === cwd || String(target).startsWith(`${cwd}${NodePath.sep}`)) stat.dev += 1;
      return stat;
    };
    NodeModule.syncBuiltinESMExports();
  }
  stage = createGeneratedBuildStage(cwd, root);
  if (operation === "publish") {
    for (const [relative, contents] of Object.entries(JSON.parse(serializedFiles))) {
      const target = NodePath.join(stage.directory, relative);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, contents);
      if (relative === "a.js") NodeFS.chmodSync(target, 0o755);
    }
    installFault();
    if (fault === "watch-ledger") {
      try {
        stage.publish(200, undefined, true);
        throw new Error("Expected the first watched publication to fail");
      } catch (error) {
        if (!error.message.includes("Injected ENOSPC")) throw error;
        send({ kind: "watch-failed", hits, message: error.message });
      }
      NodeFS.writeFileSync(NodePath.join(stage.directory, "a.js"), "watched replacement output");
      NodeFS.unlinkSync(NodePath.join(stage.directory, "b.js"));
      NodeFS.writeFileSync(NodePath.join(stage.directory, "c.js"), "watched changing chunk");
      stage.publish(300, undefined, true);
      stage.discard();
    } else {
      stage.publish(200);
    }
  } else {
    stage.discard();
  }
  send({ kind: "success", hits, inspection: inspectGeneratedBuildOwnership(cwd, root) });
} catch (error) {
  send({ kind: "failure", hits, message: error.message });
  stage?.discard();
}
NodeProcess.disconnect();
