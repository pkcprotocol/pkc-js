// CPU and memory of this process and of other processes (the Kubo daemons), per phase (issue #763). Linux only.
import { readFileSync, writeFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";

const TICK_MS = 10; // USER_HZ is 100 on Linux
function procUsage(pid) {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const mb = (key) => Math.round(Number(new RegExp(key + ":\\s+(\\d+)").exec(status)?.[1] ?? 0) / 1024);
    return { cpuMs: (Number(fields[11]) + Number(fields[12])) * TICK_MS, rssMB: mb("VmRSS"), peakRssMB: mb("VmHWM") };
}

// others: { name: pid }. Returns a function that ends the phase and gives its numbers.
export function startPhase(label, others = {}) {
    const started = performance.now();
    try {
        writeFileSync("/proc/self/clear_refs", "5"); // reset this process's peak RSS, so the peak is the phase's
    } catch {}
    const before = Object.fromEntries(Object.entries({ self: "self", ...others }).map(([name, pid]) => [name, procUsage(pid)]));
    const loop = monitorEventLoopDelay({ resolution: 10 });
    loop.enable();
    return () => {
        loop.disable();
        const seconds = (performance.now() - started) / 1000;
        const result = { phase: label, seconds: Math.round(seconds * 10) / 10, longestBlockMs: Math.round(loop.max / 1e6) };
        for (const [name, pid] of Object.entries({ self: "self", ...others })) {
            const after = procUsage(pid);
            result[name] = {
                cpuSeconds: Math.round(after.cpuMs - before[name].cpuMs) / 1000,
                rssMB: after.rssMB,
                peakRssMB: after.peakRssMB
            };
        }
        return result;
    };
}
export const kuboPids = () =>
    Object.fromEntries(
        Object.entries({ hostKubo: process.env.HOST_KUBO_PID, readerKubo: process.env.READER_KUBO_PID }).filter(([, pid]) => pid)
    );
