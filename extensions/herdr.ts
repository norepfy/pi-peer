import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

// Change just our display metadata, never Herdr's addressable agent name or the pane title.
export async function showPeer(name?: string) {
  if (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID || !process.stdin.isTTY) return;
  const bin = process.env.HERDR_BIN_PATH || "herdr";
  const options = { timeout: 1000, windowsHide: true };
  // Capture order before either command: rapid renames and reloads can finish out of order.
  const seq = process.hrtime.bigint().toString();
  try {
    // Child sessions can inherit the pane variables without owning the terminal.
    const { stdout } = await run(bin, ["pane", "process-info", "--current"], options);
    const pane = JSON.parse(stdout).result.process_info;
    if (!pane.foreground_processes.some((p: { pid: number }) => p.pid === process.pid)) return;
    await run(bin, ["pane", "report-metadata", pane.pane_id, "--source", "pi-peer", "--agent", "pi",
      "--seq", seq, ...(name ? ["--display-agent", `pi (${name})`] : ["--clear-display-agent"])], options);
  } catch { /* Optional display only. A missing or older Herdr must not break peer naming. */ }
}
