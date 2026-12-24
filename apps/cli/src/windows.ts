// What a Windows PC needs before Multipass makes the runner's VM there: virtualization on, and Hyper-V
// (Windows Pro, Enterprise, Education) or, on Windows Home, which has none, VirtualBox. Read without
// administrator rights, with Windows PowerShell, which every Windows 10 and 11 has.
import { command, type Check, type Result } from "./check.ts";
import { win32 } from "node:path";
import type { Io } from "./io.ts";

/** The edition's id (`Core…` on Windows Home), its name, whether a hypervisor runs, and whether the firmware has virtualization on. */
const FACTS = [
  "(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion').EditionID",
  "(Get-CimInstance Win32_OperatingSystem).Caption",
  "(Get-CimInstance Win32_ComputerSystem).HypervisorPresent",
  "@(Get-CimInstance Win32_Processor)[0].VirtualizationFirmwareEnabled",
].join("; ");

export function windowsChecks(io: Io, env: Record<string, string | undefined>): Check[] {
  // By its full path: Windows looks a bare name up in the current folder first.
  const powershell = win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  let facts: Promise<string[] | undefined> | undefined;
  const read = () =>
    (facts ??= (async () => {
      const lines: string[] = [];
      const code = await io.run(powershell, ["-NoProfile", "-NonInteractive", "-Command", FACTS], {
        onLine: (line) => void lines.push(line.trim()),
        timeout: 30_000,
      });
      return code === 0 && lines.length === 4 ? lines : undefined;
    })());
  return [
    async (): Promise<Result> => {
      const [edition, name] = (await read()) ?? [];
      if (!edition)
        return { status: "warning", found: "This PC's Windows edition and virtualization couldn't be read: Multipass says so if it can't make the VM." };
      if (!edition.startsWith("Core")) return { status: "ok", found: `${name}: Multipass makes the VM with Hyper-V` };
      // Windows Home has no Hyper-V; VirtualBox's installer sets this variable.
      if (env.VBOX_MSI_INSTALL_PATH) return { status: "ok", found: `${name}: Multipass makes the VM with VirtualBox, which is installed` };
      return {
        status: "problem",
        found: `${name}: Windows Home has no Hyper-V, so Multipass needs VirtualBox to make the VM.`,
        fix: `Install it (${command("winget install Oracle.VirtualBox")}), then run this again in a new terminal.`,
      };
    },
    async () => {
      const [, , hypervisor, firmware] = (await read()) ?? [];
      if (hypervisor === undefined) return undefined;
      // A running hypervisor (Hyper-V) hides the firmware's flag, which then reads False.
      if (hypervisor === "True" || firmware === "True") return { status: "ok", found: "Virtualization is on" };
      return {
        status: "problem",
        found: "Virtualization is off on this PC, so it can't run the VM.",
        fix: "Turn it on in the PC's firmware settings (UEFI or BIOS, often called Intel VT-x or AMD-V), restart, then run this again. Task Manager then shows Virtualization: Enabled under Performance, CPU.",
      };
    },
  ];
}
