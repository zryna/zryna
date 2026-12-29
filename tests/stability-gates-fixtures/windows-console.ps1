param(
    [Parameter(Mandatory)][string]$Node,
    [Parameter(Mandatory)][string]$Directory,
    [Parameter(Mandatory)][ValidateSet('Executor', 'Collector', 'ForceCollector')][string]$Mode
)
$ErrorActionPreference = 'Stop'
if ($Directory -notmatch '(?i)^D:\\.+$' -or
    ([IO.Path]::GetFullPath($Directory) -ne $PWD.ProviderPath) -or $PSScriptRoot -ne $PWD.ProviderPath -or
    ($Mode -eq 'ForceCollector' -and $env:ZRYNA_WINDOWS_FORCE_TERMINATION -ne '1') -or
    -not (Test-Path -LiteralPath (Join-Path $Directory 'private-console.fixture') -PathType Leaf)) {
    throw 'Select the owned D: fixture and explicitly enable any forced run.'
}
# This helper never attaches to an existing console or opens a process by PID.
# Its operations use only the console, process and job handles it creates.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class OwnedConsoleFixture
{
    const uint ExtendedStartupInfo = 0x00080000;
    const int JobListAttribute = 0x0002000D;
    const int PseudoConsoleAttribute = 0x00020016;
    const uint KillOnJobClose = 0x00002000;
    const int BasicAccountingInfo = 1;
    const int ExtendedLimitInfo = 9;
    const uint WaitTimeout = 258;
    const uint ForcedExitCode = 0xe4180002;

    [StructLayout(LayoutKind.Sequential)]
    struct Coord { public short X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct Startup
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public short ShowWindow, ReservedBytes;
        public IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedStartup
    {
        public Startup Start;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct CreatedProcess { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }

    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits
    {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JobAccounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, Total, Active, Terminated;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle reader, out SafeFileHandle writer, IntPtr security, uint size);

    [DllImport("kernel32.dll")]
    static extern int CreatePseudoConsole(Coord size, SafeFileHandle reader, SafeFileHandle writer,
        uint flags, out IntPtr console);

    [DllImport("kernel32.dll")]
    static extern void ClosePseudoConsole(IntPtr console);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref UIntPtr bytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr name, IntPtr value,
        UIntPtr size, IntPtr previous, IntPtr used);

    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool CreateProcessW(string application, StringBuilder argv, IntPtr processSecurity,
        IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string cwd,
        ref ExtendedStartup startup, out CreatedProcess process);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern SafeFileHandle CreateJobObjectW(IntPtr security, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int info, ref JobLimits limits, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(SafeFileHandle job, int info, out JobAccounting accounting,
        int size, out int returned);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(SafeFileHandle process, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(SafeFileHandle process, out uint exitCode);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr process, SafeFileHandle job, out bool member);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(SafeFileHandle process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(SafeFileHandle job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool WriteFile(SafeFileHandle handle, byte[] bytes, uint size,
        out uint written, IntPtr overlapped);

    static void Require(bool success, string operation)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }

    static uint ActiveProcesses(SafeFileHandle job)
    {
        int size = Marshal.SizeOf<JobAccounting>();
        Require(QueryInformationJobObject(job, BasicAccountingInfo, out var accounting, size, out _),
            "Query test job");
        return accounting.Active;
    }

    static string Quote(string value)
    {
        if (value.Contains('"') || value.EndsWith("\\") || value.Contains('\0'))
            throw new ArgumentException("Unsupported fixture argument");
        return "\"" + value + "\"";
    }

    static CreatedProcess Launch(string node, string[] args, string directory, IntPtr console, SafeFileHandle job)
    {
        var bytes = UIntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref bytes);
        if (bytes == UIntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Size attribute list");
        var list = Marshal.AllocHGlobal(checked((int)bytes.ToUInt64()));
        var jobValue = IntPtr.Zero;
        var initialized = false;
        try
        {
            Require(InitializeProcThreadAttributeList(list, 2, 0, ref bytes), "Initialize attribute list");
            initialized = true;
            jobValue = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobValue, job.DangerousGetHandle());
            var valueSize = new UIntPtr((uint)IntPtr.Size);
            Require(UpdateProcThreadAttribute(list, 0, (IntPtr)JobListAttribute, jobValue,
                valueSize, IntPtr.Zero, IntPtr.Zero), "Bind private job");
            Require(UpdateProcThreadAttribute(list, 0, (IntPtr)PseudoConsoleAttribute, console,
                valueSize, IntPtr.Zero, IntPtr.Zero), "Bind private console");
            var start = new ExtendedStartup
            {
                Start = new Startup { Size = Marshal.SizeOf<ExtendedStartup>() },
                Attributes = list
            };
            var command = new StringBuilder(string.Join(" ", new[] { node }.Concat(args).Select(Quote)));
            Require(CreateProcessW(node, command, IntPtr.Zero, IntPtr.Zero, false, ExtendedStartupInfo,
                IntPtr.Zero, directory, ref start, out var child), "Launch fixed console fixture");
            return child;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(list);
            if (jobValue != IntPtr.Zero) Marshal.FreeHGlobal(jobValue);
            Marshal.FreeHGlobal(list);
        }
    }
    public static uint[] Run(string node, string directory, bool collector, bool force)
    {
        string ready = Path.Combine(directory, "ready.json");
        string result = Path.Combine(directory, "result.json");
        string evidence = Path.Combine(directory, "evidence");
        if (File.Exists(ready) || File.Exists(result) || Directory.Exists(evidence))
            throw new IOException("Fixture already used");
        string[] args = collector
            ? new[] { "--require", Path.Combine(directory, "probe.cjs"),
                Path.Combine(directory, "source", "scripts", "stability-gates", "run.mjs"), "compatibility", evidence }
            : new[] { Path.Combine(directory, "owned-tree.mjs"), "supervisor", ready, result,
                new Uri(Path.Combine(directory, "gate", "process.mjs")).AbsoluteUri };

        Require(CreatePipe(out var consoleInput, out var input, IntPtr.Zero, 0), "Create private input pipe");
        using (consoleInput)
        using (input)
        {
            Require(CreatePipe(out var output, out var consoleOutput, IntPtr.Zero, 0), "Create private output pipe");
            using (output)
            using (consoleOutput)
            using (var stream = new FileStream(output, FileAccess.Read))
            {
                Marshal.ThrowExceptionForHR(CreatePseudoConsole(new Coord { X = 80, Y = 25 },
                    consoleInput, consoleOutput, 0, out var console));
                Task drain = null;
                try
                {
                    // Keep consuming the private output pipe even during console shutdown.
                    drain = Task.Run(() => stream.CopyTo(Stream.Null));
                    using (var job = CreateJobObjectW(IntPtr.Zero, null))
                    {
                        Require(!job.IsInvalid, "Create unnamed test job");
                        var limits = new JobLimits { Basic = new BasicLimits { Flags = KillOnJobClose } };
                        Require(SetInformationJobObject(job, ExtendedLimitInfo, ref limits,
                            Marshal.SizeOf<JobLimits>()), "Arm private job cleanup");
                        var child = Launch(node, args, directory, console, job);
                        using (var thread = new SafeFileHandle(child.Thread, true))
                        using (var process = new SafeFileHandle(child.Process, true))
                        {
                            consoleInput.Dispose();
                            consoleOutput.Dispose();
                            var timer = Stopwatch.StartNew();
                            int readyDeadlineMs = collector ? 30000 : 4000;
                            while (!File.Exists(ready))
                            {
                                if (WaitForSingleObject(process, 25) != WaitTimeout || timer.ElapsedMilliseconds > readyDeadlineMs)
                                    throw new IOException("Owned console fixture did not become ready");
                            }
                            uint before = ActiveProcesses(job);
                            if (before < 3 || WaitForSingleObject(process, 0) != WaitTimeout)
                                throw new IOException("Own supervisor, child and grandchild must be live");
                            if (force)
                            {
                                Require(IsProcessInJob(process.DangerousGetHandle(), job, out var member) && member,
                                    "Confirm original collector membership");
                                Require(IsProcessInJob(GetCurrentProcess(), job, out var observer) && !observer,
                                    "Confirm observer is outside the private job");
                                Require(TerminateProcess(process, ForcedExitCode), "Stop original owned collector");
                            }
                            else Require(WriteFile(input, new byte[] { 3 }, 1, out var written,
                                IntPtr.Zero) && written == 1, "Write private Ctrl+C input");
                            if (WaitForSingleObject(process, 15000) != 0)
                                throw new IOException("Owned console supervisor did not settle");
                            Require(GetExitCodeProcess(process, out var exitCode), "Read owned exit status");
                            uint descendants = 0;
                            if (force)
                            {
                                descendants = ActiveProcesses(job);
                                if (descendants == 0 || exitCode != ForcedExitCode)
                                    throw new IOException("Expected the forced collector exit and live descendants");
                                Require(TerminateJobObject(job, ForcedExitCode), "Stop only the private job");
                            }
                            timer.Restart();
                            uint after;
                            while ((after = ActiveProcesses(job)) != 0 && timer.ElapsedMilliseconds < 2000)
                                Thread.Sleep(25);
                            if (after != 0) throw new IOException("Owned test job retained processes");
                            return new[] { exitCode, before, after, descendants };
                        }
                    }
                }
                finally
                {
                    consoleInput.Dispose();
                    consoleOutput.Dispose();
                    ClosePseudoConsole(console);
                    if (drain != null && !drain.Wait(TimeSpan.FromSeconds(3)))
                        throw new IOException("Private console output did not close");
                }
            }
        }
    }
}
'@
$observation = [OwnedConsoleFixture]::Run($Node, $Directory, ($Mode -ne 'Executor'), ($Mode -eq 'ForceCollector'))
$summary = [ordered]@{
    mode = $Mode
    exitCode = $observation[0]
    activeBeforeInput = $observation[1]
    activeAfterExit = $observation[2]
    activeAfterCollectorExit = $observation[3]
} | ConvertTo-Json -Compress
'ZRYNA-418-CONSOLE-OBSERVATION ' + $summary
