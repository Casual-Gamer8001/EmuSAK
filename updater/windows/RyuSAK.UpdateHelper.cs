// EmuSAK (formerly RyuSAK) Windows update helper (C# 5, .NET Framework 4). Built by scripts/build-update-helper.js.
//
// EmuSAK hands updates over the way MDPro4's updater does: the app downloads and verifies the installer,
// copies this helper into the update's staging folder, writes a job file, starts the helper and quits.
// From then on the helper owns the install:
//   1. one helper per install (a named mutex, plus a lock file EmuSAK checks before it opens),
//   2. wait a bounded time for every EmuSAK process from this install to exit, or stop with no changes,
//   3. hash the installer bytes it is about to run and compare them with the job,
//   4. back up the install, run Inno Setup silently with its own log, then check the exit code and the
//      version that got installed,
//   5. put the backup back if anything fails, and keep it as recovery files if even that fails,
//   6. record the outcome for EmuSAK to show and reopen EmuSAK.
// The program file is still RyuSAK.exe. The job can name other program files to check and reopen, so a later
// version that installs the program under its new name updates just as well.
// While it works, its window shows each step and one bar for the whole update that only moves forward, filled by real
// progress: the installer bytes hashed, the backup bytes copied, and the files setup has installed (from setup's log,
// plus the bytes its engine has written of the file it is on).
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("EmuSAK Update Helper")]
[assembly: AssemblyProduct("EmuSAK Update Helper")]
[assembly: AssemblyVersion("1.1.0.0")]
[assembly: AssemblyFileVersion("1.1.0.0")]

namespace RyuSAK.UpdateHelper
{
    internal static class ExitCodes
    {
        public const int Success = 0;
        public const int InvalidJob = 2;
        public const int AlreadyRunning = 3;
        public const int Aborted = 10;
        public const int RolledBack = 11;
        public const int RecoveryNeeded = 12;
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            bool headless = Array.IndexOf(args, "--headless") >= 0;
            string jobPath = ParseJobPath(args);
            if (jobPath == null)
            {
                Fail(headless, null, "The helper requires a --job <path> argument.");
                return ExitCodes.InvalidJob;
            }

            UpdateJob job;
            try
            {
                job = UpdateJob.Load(jobPath);
            }
            catch (Exception error)
            {
                Fail(headless, jobPath, error.Message);
                return ExitCodes.InvalidJob;
            }

            using (Mutex mutex = new Mutex(false, GetInstallationMutexName(job.InstallDir)))
            {
                bool owned = false;
                bool released = false;
                // The window lets go as soon as the update has ended, so the EmuSAK it reopened can start another one.
                Action release = delegate
                {
                    if (owned && !released)
                    {
                        released = true;
                        mutex.ReleaseMutex();
                    }
                };

                try
                {
                    try
                    {
                        owned = mutex.WaitOne(0);
                    }
                    catch (AbandonedMutexException)
                    {
                        owned = true;
                    }

                    if (!owned)
                    {
                        UpdateLog.Write(job.LogPath, "Another update is already running for " + job.InstallDir + ". Nothing was changed.");
                        return ExitCodes.AlreadyRunning;
                    }

                    UpdateRunner runner = new UpdateRunner(job);
                    if (headless)
                    {
                        runner.Run();
                    }
                    else
                    {
                        try
                        {
                            NativeMethods.SetProcessDPIAware();
                        }
                        catch (Exception)
                        {
                        }

                        Application.EnableVisualStyles();
                        Application.SetCompatibleTextRenderingDefault(false);
                        Application.Run(new UpdateWindow(runner, job, release));
                    }

                    return runner.ExitCode;
                }
                finally
                {
                    release();
                }
            }
        }

        private static string ParseJobPath(string[] args)
        {
            for (int index = 0; index < args.Length - 1; index++)
            {
                if (string.Equals(args[index], "--job", StringComparison.OrdinalIgnoreCase))
                {
                    return args[index + 1];
                }
            }

            return null;
        }

        // Same idea as MDPro4: the mutex name is derived from the install path, so two installs never block each other.
        private static string GetInstallationMutexName(string installDir)
        {
            string normalized = Path.GetFullPath(installDir).TrimEnd('\\').ToUpperInvariant();
            return "Local\\RyuSAK.Update." + Hashing.Sha256Hex(Encoding.UTF8.GetBytes(normalized));
        }

        private static void Fail(bool headless, string jobPath, string message)
        {
            Console.Error.WriteLine(message);
            if (jobPath != null)
            {
                try
                {
                    UpdateLog.Write(Path.Combine(Path.GetDirectoryName(Path.GetFullPath(jobPath)), "helper-error.log"), message);
                }
                catch (Exception)
                {
                }
            }

            if (!headless)
            {
                MessageBox.Show(message, "EmuSAK Update", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
    }

    [DataContract]
    internal sealed class UpdateJob
    {
        public const string SchemaName = "ryusak-update-job-v1";

        [DataMember(Name = "schema")] public string Schema { get; set; }
        [DataMember(Name = "installerPath")] public string InstallerPath { get; set; }
        [DataMember(Name = "installerSha256")] public string InstallerSha256 { get; set; }
        [DataMember(Name = "installerSize")] public long InstallerSize { get; set; }
        [DataMember(Name = "installDir")] public string InstallDir { get; set; }
        [DataMember(Name = "launchExe")] public string LaunchExe { get; set; }
        // Other program file names in the install directory that a newer version may install instead of LaunchExe.
        [DataMember(Name = "launchExeCandidates")] public string[] LaunchExeCandidates { get; set; }
        [DataMember(Name = "waitPid")] public int WaitPid { get; set; }
        [DataMember(Name = "currentVersion")] public string CurrentVersion { get; set; }
        [DataMember(Name = "targetVersion")] public string TargetVersion { get; set; }
        [DataMember(Name = "portable")] public bool Portable { get; set; }
        [DataMember(Name = "logPath")] public string LogPath { get; set; }
        [DataMember(Name = "installerLogPath")] public string InstallerLogPath { get; set; }
        [DataMember(Name = "statusPath")] public string StatusPath { get; set; }
        [DataMember(Name = "lockPath")] public string LockPath { get; set; }
        [DataMember(Name = "backupDir")] public string BackupDir { get; set; }
        [DataMember(Name = "preserve")] public string[] Preserve { get; set; }
        [DataMember(Name = "handoffTimeoutSeconds")] public int HandoffTimeoutSeconds { get; set; }
        [DataMember(Name = "installTimeoutSeconds")] public int InstallTimeoutSeconds { get; set; }
        // The window's texts in the player's language; anything missing is shown in English.
        [DataMember(Name = "text")] public HelperText Text { get; set; }

        public static UpdateJob Load(string jobPath)
        {
            if (!File.Exists(jobPath))
            {
                throw new InvalidDataException("The update job file was not found: " + jobPath);
            }

            UpdateJob job;
            try
            {
                // Tolerate a UTF-8 byte order mark (e.g. a job edited by hand); the JSON serializer does not.
                byte[] bytes = File.ReadAllBytes(jobPath);
                int offset = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
                using (MemoryStream stream = new MemoryStream(bytes, offset, bytes.Length - offset))
                {
                    job = (UpdateJob)new DataContractJsonSerializer(typeof(UpdateJob)).ReadObject(stream);
                }
            }
            catch (Exception error)
            {
                throw new InvalidDataException("The update job file could not be parsed: " + error.Message);
            }

            if (job == null)
            {
                throw new InvalidDataException("The update job file is empty.");
            }

            job.Validate();
            return job;
        }

        private void Validate()
        {
            if (Schema != SchemaName)
            {
                throw new InvalidDataException("Unsupported update job schema '" + Schema + "'.");
            }

            InstallDir = Path.GetFullPath(Require("installDir", InstallDir)).TrimEnd('\\');
            if (!Directory.Exists(InstallDir))
            {
                throw new InvalidDataException("The update job field 'installDir' points to a missing directory: " + InstallDir);
            }

            InstallerPath = RequireFile("installerPath", InstallerPath);
            LaunchExe = RequireFile("launchExe", LaunchExe);
            if (!LaunchExe.StartsWith(InstallDir + "\\", StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException("The update job field 'launchExe' is outside the install directory.");
            }

            InstallerSha256 = Require("installerSha256", InstallerSha256).Trim().ToLowerInvariant();
            if (InstallerSha256.Length != 64)
            {
                throw new InvalidDataException("The update job field 'installerSha256' is not a SHA-256 hash.");
            }

            Require("targetVersion", TargetVersion);
            LogPath = Path.GetFullPath(Require("logPath", LogPath));
            InstallerLogPath = Path.GetFullPath(Require("installerLogPath", InstallerLogPath));
            StatusPath = Path.GetFullPath(Require("statusPath", StatusPath));
            LockPath = Path.GetFullPath(Require("lockPath", LockPath));
            BackupDir = Path.GetFullPath(Require("backupDir", BackupDir)).TrimEnd('\\');
            string stagingRoot = Path.GetDirectoryName(BackupDir).TrimEnd('\\') + "\\";
            if ((InstallDir + "\\").StartsWith(stagingRoot, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException("The update job's staging folder must not contain the install directory.");
            }

            if (Preserve == null)
            {
                Preserve = new string[0];
            }

            if (LaunchExeCandidates == null)
            {
                LaunchExeCandidates = new string[0];
            }

            foreach (string name in LaunchExeCandidates)
            {
                if (string.IsNullOrEmpty(name) || name.IndexOfAny(new[] { '\\', '/', ':' }) >= 0 || !name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidDataException("The update job field 'launchExeCandidates' must only list program file names.");
                }
            }

            if (HandoffTimeoutSeconds <= 0)
            {
                HandoffTimeoutSeconds = 120;
            }

            if (InstallTimeoutSeconds <= 0)
            {
                InstallTimeoutSeconds = 900;
            }

            if (Text == null)
            {
                Text = new HelperText();
            }
        }

        private static string Require(string fieldName, string value)
        {
            if (string.IsNullOrWhiteSpace(value))
            {
                throw new InvalidDataException("The update job field '" + fieldName + "' is missing.");
            }

            return value;
        }

        private static string RequireFile(string fieldName, string value)
        {
            string fullPath = Path.GetFullPath(Require(fieldName, value));
            if (!File.Exists(fullPath))
            {
                throw new InvalidDataException("The update job field '" + fieldName + "' points to a missing file: " + fullPath);
            }

            return fullPath;
        }
    }

    // The window's texts, from EmuSAK in the player's language. A text that is missing, too long or whose placeholders
    // don't fit falls back to the English one built in here.
    [DataContract]
    internal sealed class HelperText
    {
        [DataMember(Name = "windowTitle")] public string WindowTitle { get; set; }
        [DataMember(Name = "subtitle")] public string Subtitle { get; set; }
        [DataMember(Name = "failedSubtitle")] public string FailedSubtitle { get; set; }
        [DataMember(Name = "waiting")] public string Waiting { get; set; }
        [DataMember(Name = "closed")] public string Closed { get; set; }
        [DataMember(Name = "checking")] public string Checking { get; set; }
        [DataMember(Name = "checked")] public string Checked { get; set; }
        [DataMember(Name = "checkedDetail")] public string CheckedDetail { get; set; }
        [DataMember(Name = "backingUp")] public string BackingUp { get; set; }
        [DataMember(Name = "backedUp")] public string BackedUp { get; set; }
        [DataMember(Name = "backedUpDetail")] public string BackedUpDetail { get; set; }
        [DataMember(Name = "installing")] public string Installing { get; set; }
        [DataMember(Name = "installed")] public string Installed { get; set; }
        [DataMember(Name = "installingFiles")] public string InstallingFiles { get; set; }
        [DataMember(Name = "startingInstaller")] public string StartingInstaller { get; set; }
        [DataMember(Name = "opening")] public string Opening { get; set; }
        [DataMember(Name = "opened")] public string Opened { get; set; }
        [DataMember(Name = "megabytes")] public string Megabytes { get; set; }
        [DataMember(Name = "note")] public string Note { get; set; }
        [DataMember(Name = "finished")] public string Finished { get; set; }
        [DataMember(Name = "restoring")] public string Restoring { get; set; }
        [DataMember(Name = "cancelledHeading")] public string CancelledHeading { get; set; }
        [DataMember(Name = "failedHeading")] public string FailedHeading { get; set; }
        [DataMember(Name = "recovery")] public string Recovery { get; set; }
        [DataMember(Name = "openLog")] public string OpenLog { get; set; }
        [DataMember(Name = "openBackup")] public string OpenBackup { get; set; }
        [DataMember(Name = "close")] public string Close { get; set; }

        public static string Pick(string value, string fallback)
        {
            return string.IsNullOrWhiteSpace(value) || value.Length > 300 ? fallback : value;
        }

        public static string Format(string value, string fallback, params object[] args)
        {
            try
            {
                return string.Format(CultureInfo.CurrentCulture, Pick(value, fallback), args);
            }
            catch (FormatException)
            {
                return string.Format(CultureInfo.CurrentCulture, fallback, args);
            }
        }
    }

    internal static class Steps
    {
        public const int Wait = 0;
        public const int Check = 1;
        public const int Backup = 2;
        public const int Install = 3;
        public const int Open = 4;
        public const int Count = 5;
    }

    // A snapshot of how far the update is, for the window. Fraction runs from 0 to 1 within the step, or is -1 while
    // nothing can be measured. Restoring is set while the previous version is put back after a failed install. Outcome
    // stays null until the update has ended; FailedStep is the step it ended in when it didn't succeed.
    internal sealed class HelperProgress
    {
        public readonly int Step;
        public readonly double Fraction;
        public readonly long DoneBytes;
        public readonly long TotalBytes;
        public readonly string FileName;
        public readonly bool Restoring;
        public readonly string Outcome;
        public readonly int FailedStep;

        public HelperProgress(int step, double fraction, long doneBytes, long totalBytes, string fileName, bool restoring, string outcome, int failedStep)
        {
            Step = step;
            Fraction = fraction;
            DoneBytes = doneBytes;
            TotalBytes = totalBytes;
            FileName = fileName;
            Restoring = restoring;
            Outcome = outcome;
            FailedStep = failedStep;
        }
    }

    [DataContract]
    internal sealed class UpdateStatus
    {
        [DataMember(Name = "schema", Order = 0)] public string Schema { get; set; }
        [DataMember(Name = "result", Order = 1)] public string Result { get; set; }
        [DataMember(Name = "fromVersion", Order = 2)] public string FromVersion { get; set; }
        [DataMember(Name = "targetVersion", Order = 3)] public string TargetVersion { get; set; }
        [DataMember(Name = "message", Order = 4)] public string Message { get; set; }
        [DataMember(Name = "logPath", Order = 5)] public string LogPath { get; set; }
        [DataMember(Name = "recoveryPath", Order = 6, EmitDefaultValue = false)] public string RecoveryPath { get; set; }
        [DataMember(Name = "finishedAt", Order = 7)] public string FinishedAt { get; set; }
        [DataMember(Name = "acknowledged", Order = 8)] public bool Acknowledged { get; set; }
    }

    // Thrown before any install file was touched.
    internal sealed class NoChangesException : Exception
    {
        public NoChangesException(string message, bool appStillRunning)
            : base(message)
        {
            AppStillRunning = appStillRunning;
        }

        public bool AppStillRunning { get; private set; }
    }

    // Thrown when setup ran past its time limit and couldn't be stopped, so a rollback would race it.
    internal sealed class SetupStillRunningException : Exception
    {
        public SetupStillRunningException(string message)
            : base(message)
        {
        }
    }

    internal static class UpdateLog
    {
        private static readonly object Sync = new object();

        public static void Write(string logPath, string message)
        {
            string line = "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + "] " + message + Environment.NewLine;
            lock (Sync)
            {
                try
                {
                    string directory = Path.GetDirectoryName(logPath);
                    if (!string.IsNullOrEmpty(directory))
                    {
                        Directory.CreateDirectory(directory);
                    }

                    File.AppendAllText(logPath, line, new UTF8Encoding(false));
                }
                catch (Exception)
                {
                    // Logging must never be the reason an update fails.
                }
            }
        }
    }

    internal static class Hashing
    {
        public static string Sha256Hex(byte[] data)
        {
            using (SHA256CryptoServiceProvider sha = new SHA256CryptoServiceProvider())
            {
                return ToHex(sha.ComputeHash(data));
            }
        }

        // Hashes the rest of the stream, reporting the bytes read so far after each megabyte.
        public static string Sha256Hex(Stream stream, Action<long> onProgress)
        {
            using (SHA256CryptoServiceProvider sha = new SHA256CryptoServiceProvider())
            {
                byte[] buffer = new byte[1024 * 1024];
                long total = 0;
                int read;
                while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
                {
                    sha.TransformBlock(buffer, 0, read, null, 0);
                    total += read;
                    onProgress(total);
                }

                sha.TransformFinalBlock(buffer, 0, 0);
                return ToHex(sha.Hash);
            }
        }

        private static string ToHex(byte[] bytes)
        {
            return BitConverter.ToString(bytes).Replace("-", string.Empty).ToLowerInvariant();
        }
    }

    internal static class NativeMethods
    {
        private const uint ProcessQueryLimitedInformation = 0x1000;
        private const uint SnapshotProcesses = 0x00000002;
        private static readonly IntPtr InvalidHandleValue = new IntPtr(-1);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct ProcessEntry32
        {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")]
        private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry32 entry);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")]
        private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry32 entry);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, int processId);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder exeName, ref int size);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        [StructLayout(LayoutKind.Sequential)]
        private struct IoCounters
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        private delegate uint CopyProgressRoutine(long totalFileSize, long totalBytesTransferred, long streamSize, long streamBytesTransferred, uint streamNumber, uint callbackReason, IntPtr sourceFile, IntPtr destinationFile, IntPtr data);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetProcessIoCounters(IntPtr process, out IoCounters counters);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetProcessTimes(IntPtr process, out long creationTime, out long exitTime, out long kernelTime, out long userTime);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "CopyFileExW")]
        private static extern bool CopyFileEx(string existingFileName, string newFileName, CopyProgressRoutine progressRoutine, IntPtr data, IntPtr cancel, uint copyFlags);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SystemParametersInfo(uint action, uint param, ref bool value, uint winIni);

        [DllImport("kernel32.dll")]
        private static extern bool QueryUnbiasedInterruptTime(out ulong unbiasedTime);

        // Works for elevated processes too, unlike Process.MainModule.
        public static string GetProcessImagePath(int processId)
        {
            IntPtr handle = OpenProcess(ProcessQueryLimitedInformation, false, processId);
            if (handle == IntPtr.Zero)
            {
                return null;
            }

            try
            {
                StringBuilder buffer = new StringBuilder(1024);
                int size = buffer.Capacity;
                return QueryFullProcessImageName(handle, 0, buffer, ref size) ? buffer.ToString(0, size) : null;
            }
            finally
            {
                CloseHandle(handle);
            }
        }

        // Maps every running process id to its parent's id.
        public static Dictionary<int, int> GetParentProcessIds()
        {
            Dictionary<int, int> parents = new Dictionary<int, int>();
            IntPtr snapshot = CreateToolhelp32Snapshot(SnapshotProcesses, 0);
            if (snapshot == InvalidHandleValue)
            {
                return parents;
            }

            try
            {
                ProcessEntry32 entry = new ProcessEntry32();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(ProcessEntry32));
                if (Process32First(snapshot, ref entry))
                {
                    do
                    {
                        parents[(int)entry.th32ProcessID] = (int)entry.th32ParentProcessID;
                    }
                    while (Process32Next(snapshot, ref entry));
                }
            }
            finally
            {
                CloseHandle(snapshot);
            }

            return parents;
        }

        // Copies a file the way File.Copy(source, target, true) does, reporting the bytes copied so far.
        public static void CopyFile(string source, string target, Action<long> onProgress)
        {
            CopyProgressRoutine routine = delegate(long totalFileSize, long transferred, long streamSize, long streamTransferred, uint streamNumber, uint reason, IntPtr sourceFile, IntPtr destinationFile, IntPtr data)
            {
                try
                {
                    onProgress(transferred);
                }
                catch (Exception)
                {
                }

                return 0;
            };

            bool copied = CopyFileEx(source, target, routine, IntPtr.Zero, IntPtr.Zero, 0);
            int error = Marshal.GetLastWin32Error();
            GC.KeepAlive(routine);
            if (copied)
            {
                return;
            }

            // The same exception types File.Copy throws, so failed copies are retried the same way.
            string message = new Win32Exception(error).Message + " (" + source + ")";
            switch (error)
            {
                case 2:
                    throw new FileNotFoundException(message, source);
                case 3:
                    throw new DirectoryNotFoundException(message);
                case 5:
                    throw new UnauthorizedAccessException(message);
                default:
                    throw new IOException(message, unchecked((int)0x80070000) | error);
            }
        }

        public static IntPtr OpenProcessForQuery(int processId)
        {
            return OpenProcess(ProcessQueryLimitedInformation, false, processId);
        }

        public static void CloseProcessHandle(IntPtr process)
        {
            if (process != IntPtr.Zero)
            {
                CloseHandle(process);
            }
        }

        public static bool TryGetCreationTime(IntPtr process, out long created)
        {
            long exited;
            long kernel;
            long user;
            return GetProcessTimes(process, out created, out exited, out kernel, out user);
        }

        // The bytes a process has written so far, to files and anything else.
        public static bool TryGetWrittenBytes(IntPtr process, out long written)
        {
            IoCounters counters;
            if (GetProcessIoCounters(process, out counters))
            {
                written = (long)counters.WriteTransferCount;
                return true;
            }

            written = 0;
            return false;
        }

        // Windows 10 (version 2004 and later) and 11 draw the title bar dark; Windows 11 also takes its colour. Older
        // versions ignore both.
        public static void UseDarkTitleBar(IntPtr window, Color caption)
        {
            try
            {
                int on = 1;
                if (DwmSetWindowAttribute(window, 20, ref on, sizeof(int)) != 0)
                {
                    DwmSetWindowAttribute(window, 19, ref on, sizeof(int));
                }

                int colour = caption.R | (caption.G << 8) | (caption.B << 16);
                DwmSetWindowAttribute(window, 35, ref colour, sizeof(int));
            }
            catch (Exception)
            {
            }
        }

        // False when "Animation effects" is turned off in Windows' settings.
        public static bool AnimationsEnabled()
        {
            try
            {
                bool enabled = true;
                return !SystemParametersInfo(0x1042, 0, ref enabled, 0) || enabled;
            }
            catch (Exception)
            {
                return true;
            }
        }

        // Milliseconds on a clock that, like a timed wait for a process on Windows 8 and later, doesn't count time the PC
        // spends asleep and doesn't move when the system clock is changed.
        public static long AwakeMilliseconds()
        {
            ulong time;
            if (QueryUnbiasedInterruptTime(out time))
            {
                return (long)(time / 10000);
            }

            return Stopwatch.GetTimestamp() / Math.Max(1, Stopwatch.Frequency / 1000);
        }
    }

    // Follows Inno Setup while it installs, so the window can show real progress. Setup's log names each file as setup
    // starts on it, and the setup engine's write counter says how far into that file it is: setup writes each file to a
    // temporary file that already has its final size, so the files themselves can't tell.
    internal sealed class InstallTracker : IDisposable
    {
        private const string DestinationPrefix = "Dest filename: ";
        private const int MaxEngineSearches = 600;
        private const int MaxLineBytes = 64 * 1024;

        private readonly int _setupId;
        private readonly long _setupCreated;
        private readonly string _logPath;
        private readonly string _installRoot;
        private readonly Dictionary<string, long> _previousSizes;
        private readonly long _expectedBytes;
        private readonly MemoryStream _line = new MemoryStream();
        private long _logPosition;
        private IntPtr _engine = IntPtr.Zero;
        private long _engineWritesAtStart;
        private int _engineSearches;
        private long _completedBytes;
        private string _currentPath;
        private long _currentExpected = -1;
        private long _progressBytes;

        // logPath is null when setup's log can't be followed. previousSizes holds the size of each file of the install
        // before the update, by path within the install folder; expectedBytes is their total.
        public InstallTracker(Process setup, string logPath, string installRoot, Dictionary<string, long> previousSizes, long expectedBytes)
        {
            _setupId = setup.Id;
            _logPath = logPath;
            _installRoot = installRoot;
            _previousSizes = previousSizes;
            _expectedBytes = expectedBytes;
            try
            {
                long created;
                if (NativeMethods.TryGetCreationTime(setup.Handle, out created))
                {
                    _setupCreated = created;
                }
            }
            catch (Exception)
            {
            }
        }

        // The file setup is on, by its path within the install folder.
        public string CurrentFile { get; private set; }

        public long DoneBytes
        {
            get { return _progressBytes; }
        }

        public long TotalBytes
        {
            get { return Math.Max(_expectedBytes, _progressBytes); }
        }

        // Kept below 1 until setup exits, and it only moves forward.
        public double Fraction
        {
            get
            {
                long total = TotalBytes;
                return total <= 0 ? 0 : Math.Min(0.99, (double)_progressBytes / total);
            }
        }

        public void Poll()
        {
            try
            {
                FindEngine();
            }
            catch (Exception)
            {
            }

            try
            {
                ReadLog();
            }
            catch (Exception)
            {
            }

            long progress = _completedBytes;
            long written;
            if (_currentPath != null && _engine != IntPtr.Zero && NativeMethods.TryGetWrittenBytes(_engine, out written))
            {
                // What the engine wrote counts for the file it is on, but never beyond that file's size.
                long upper = _currentExpected >= 0 ? _completedBytes + _currentExpected : long.MaxValue;
                progress = Math.Max(_completedBytes, Math.Min(written - _engineWritesAtStart, upper));
            }

            _progressBytes = Math.Max(_progressBytes, progress);
        }

        public void Dispose()
        {
            NativeMethods.CloseProcessHandle(_engine);
            _engine = IntPtr.Zero;
            _line.Dispose();
        }

        // Setup.exe is only a loader; the engine that writes the files is its child process.
        private void FindEngine()
        {
            if (_engine != IntPtr.Zero || _engineSearches >= MaxEngineSearches)
            {
                return;
            }

            _engineSearches++;
            foreach (KeyValuePair<int, int> entry in NativeMethods.GetParentProcessIds())
            {
                if (entry.Value != _setupId || entry.Key == _setupId)
                {
                    continue;
                }

                IntPtr handle = NativeMethods.OpenProcessForQuery(entry.Key);
                if (handle == IntPtr.Zero)
                {
                    continue;
                }

                // A recorded parent id can belong to an older process that had the same id; a real child never
                // started before its parent.
                long created;
                long written;
                if (NativeMethods.TryGetCreationTime(handle, out created) && created >= _setupCreated && NativeMethods.TryGetWrittenBytes(handle, out written))
                {
                    _engine = handle;
                    _engineWritesAtStart = written;
                    return;
                }

                NativeMethods.CloseProcessHandle(handle);
            }
        }

        private void ReadLog()
        {
            if (_logPath == null || !File.Exists(_logPath))
            {
                return;
            }

            using (FileStream stream = new FileStream(_logPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                if (stream.Length < _logPosition)
                {
                    _logPosition = 0;
                    _line.SetLength(0);
                }

                stream.Position = _logPosition;
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
                {
                    _logPosition += read;
                    int start = 0;
                    for (int index = 0; index < read; index++)
                    {
                        if (buffer[index] != (byte)'\n')
                        {
                            continue;
                        }

                        _line.Write(buffer, start, index - start);
                        HandleLine(Encoding.UTF8.GetString(_line.GetBuffer(), 0, (int)_line.Length).TrimStart('\uFEFF').TrimEnd('\r', ' '));
                        _line.SetLength(0);
                        start = index + 1;
                    }

                    if (_line.Length + read - start > MaxLineBytes)
                    {
                        _line.SetLength(0);
                    }
                    else
                    {
                        _line.Write(buffer, start, read - start);
                    }
                }
            }
        }

        private void HandleLine(string line)
        {
            int destination = line.IndexOf(DestinationPrefix, StringComparison.Ordinal);
            if (destination >= 0)
            {
                StartFile(line.Substring(destination + DestinationPrefix.Length).Trim());
            }
            else if (line.EndsWith("Successfully installed the file.", StringComparison.Ordinal) || line.EndsWith("Leaving temporary file in place for now.", StringComparison.Ordinal))
            {
                CompleteFile();
            }
        }

        private void StartFile(string path)
        {
            CompleteFile();
            // Shortcuts land outside the install folder; they are tiny and not part of the install's size.
            if (!path.StartsWith(_installRoot, StringComparison.OrdinalIgnoreCase))
            {
                return;
            }

            string relative = path.Substring(_installRoot.Length);
            long size;
            _currentPath = path;
            _currentExpected = _previousSizes.TryGetValue(relative, out size) ? size : -1;
            CurrentFile = relative;
        }

        private void CompleteFile()
        {
            if (_currentPath == null)
            {
                return;
            }

            long size = _currentExpected;
            try
            {
                FileInfo file = new FileInfo(_currentPath);
                if (file.Exists)
                {
                    size = file.Length;
                }
            }
            catch (Exception)
            {
            }

            if (size > 0)
            {
                _completedBytes += size;
            }

            _currentPath = null;
            _currentExpected = -1;
        }
    }

    // Mirrors the window's bar on its taskbar button.
    internal sealed class TaskbarProgress : IDisposable
    {
        public const int NoProgress = 0;
        public const int Busy = 1;
        public const int Normal = 2;
        public const int Error = 4;

        [ComImport]
        [Guid("ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface ITaskbarList3
        {
            [PreserveSig]
            int HrInit();

            [PreserveSig]
            int AddTab(IntPtr window);

            [PreserveSig]
            int DeleteTab(IntPtr window);

            [PreserveSig]
            int ActivateTab(IntPtr window);

            [PreserveSig]
            int SetActiveAlt(IntPtr window);

            [PreserveSig]
            int MarkFullscreenWindow(IntPtr window, [MarshalAs(UnmanagedType.Bool)] bool fullscreen);

            [PreserveSig]
            int SetProgressValue(IntPtr window, ulong completed, ulong total);

            [PreserveSig]
            int SetProgressState(IntPtr window, int state);
        }

        [ComImport]
        [Guid("56FDF344-FD6D-11d0-958A-006097C9A090")]
        [ClassInterface(ClassInterfaceType.None)]
        private class TaskbarList
        {
        }

        private ITaskbarList3 _taskbar;
        private bool _unavailable;
        private int _state = -1;
        private int _value = -1;

        public void Show(IntPtr window, int state, double fraction)
        {
            if (_unavailable)
            {
                return;
            }

            try
            {
                if (_taskbar == null)
                {
                    _taskbar = (ITaskbarList3)new TaskbarList();
                    _taskbar.HrInit();
                }

                // Calls fail until Windows has made the taskbar button, so they are only counted once they work.
                if (state != _state && _taskbar.SetProgressState(window, state) >= 0)
                {
                    _state = state;
                    _value = -1;
                }

                int value = (int)Math.Round(Math.Max(0, Math.Min(1, fraction)) * 1000);
                if ((state == Normal || state == Error) && state == _state && value != _value && _taskbar.SetProgressValue(window, (ulong)value, 1000) >= 0)
                {
                    _value = value;
                }
            }
            catch (Exception)
            {
                _unavailable = true;
            }
        }

        public void Dispose()
        {
            if (_taskbar != null)
            {
                Marshal.ReleaseComObject(_taskbar);
                _taskbar = null;
            }
        }
    }

    internal sealed class UpdateRunner
    {
        private const int RetryAttempts = 20;
        private const int RetryDelayMilliseconds = 500;
        private const int MaxBackupFiles = 5000;
        private const long MaxBackupBytes = 3L * 1024 * 1024 * 1024;
        private const string TimestampFormat = "yyyy-MM-dd'T'HH:mm:ss.fff'Z'";

        private readonly UpdateJob _job;
        private readonly string _installRoot;
        private readonly string _stagingRoot;
        // The program to reopen: the job's LaunchExe, or the program file the new version installed instead.
        private string _launchExe;
        private readonly List<string> _backedUpFiles = new List<string>();
        private readonly HashSet<string> _backedUpSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, long> _backedUpSizes = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        private readonly HashSet<string> _directoriesBefore = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly long[] _stepBytes = new long[Steps.Count];
        private long _backupBytes;
        private int _currentStep;
        private bool _restoring;
        private bool _outcomeKnown;
        private volatile HelperProgress _latest;

        public UpdateRunner(UpdateJob job)
        {
            _job = job;
            _installRoot = job.InstallDir + "\\";
            _stagingRoot = Path.GetDirectoryName(job.BackupDir).TrimEnd('\\') + "\\";
            _launchExe = job.LaunchExe;
            ExitCode = ExitCodes.Aborted;
            Outcome = "aborted";
            OutcomeMessage = "The update did not run.";
            FailedStep = -1;
        }

        public int ExitCode { get; private set; }

        public string Outcome { get; private set; }

        public string OutcomeMessage { get; private set; }

        // True when RyuSAK is not reopened, so the window has to explain what happened.
        public bool KeepWindowOpen { get; private set; }

        public string RecoveryPath { get; private set; }

        // The step the update was on when it didn't succeed.
        public int FailedStep { get; private set; }

        // Set by the window: wait until the reopened EmuSAK shows its window, so the update window closes as it appears.
        public bool WaitForReopenedWindow { get; set; }

        // The latest progress, read by the window on its own timer so a fast copy never floods it with messages.
        public HelperProgress LatestProgress
        {
            get { return _latest; }
        }

        // The bytes a finished step handled: the installer it checked, the install it backed up.
        public long GetStepBytes(int step)
        {
            return Interlocked.Read(ref _stepBytes[step]);
        }

        public void Run()
        {
            WriteLock();
            Log("Starting update from " + _job.CurrentVersion + " to " + _job.TargetVersion + " using " + _job.InstallerPath);
            bool changesStarted = false;
            bool relaunch = false;

            try
            {
                Report(Steps.Wait, -1, 0, 0, null);
                WaitForRyuSakToExit();

                using (OpenVerifiedInstaller())
                {
                    BackUpInstall();
                    changesStarted = true;
                    RunInstaller();
                }

                VerifyInstalledVersion();
                Report(Steps.Install, 1, _backupBytes, _backupBytes, null);
                Log("Update applied successfully.");
                Finish("success", "EmuSAK " + _job.TargetVersion + " was installed.", ExitCodes.Success);
                relaunch = true;
                Report(Steps.Open, 0, 0, 0, null);
                CleanUpAfterSuccess();
            }
            catch (NoChangesException error)
            {
                FailedStep = _currentStep;
                Log(error.Message);
                DeleteDirectoryQuietly(_job.BackupDir);
                relaunch = !error.AppStillRunning;
                Finish("aborted", error.Message, ExitCodes.Aborted);
            }
            catch (Exception error)
            {
                FailedStep = _currentStep;
                // Whatever happened, the previous version is what stays (or comes back), so that is what reopens.
                _launchExe = _job.LaunchExe;
                Log("Update failed: " + error.Message);
                if (!changesStarted)
                {
                    DeleteDirectoryQuietly(_job.BackupDir);
                    relaunch = true;
                    Finish("aborted", error.Message + " No files were changed.", ExitCodes.Aborted);
                }
                else if (!(error is SetupStillRunningException) && RollBack())
                {
                    relaunch = true;
                    Finish("rolled-back", error.Message, ExitCodes.RolledBack);
                }
                else
                {
                    RecoveryPath = _job.BackupDir;
                    Log("Recovery files retained at " + RecoveryPath);
                    Finish("failed", error.Message, ExitCodes.RecoveryNeeded);
                }
            }
            finally
            {
                KeepWindowOpen = !relaunch;
                WriteStatus();
                DeleteLock();
                if (relaunch)
                {
                    Relaunch();
                }
            }
        }

        private void Finish(string outcome, string message, int exitCode)
        {
            Outcome = outcome;
            OutcomeMessage = message;
            ExitCode = exitCode;
            _outcomeKnown = true;
        }

        private void WaitForRyuSakToExit()
        {
            int timeoutSeconds = _job.HandoffTimeoutSeconds;
            DateTime started = DateTime.UtcNow;
            DateTime deadline = started.AddSeconds(timeoutSeconds);

            if (_job.WaitPid > 0)
            {
                Process parent = null;
                try
                {
                    parent = Process.GetProcessById(_job.WaitPid);
                }
                catch (ArgumentException)
                {
                    Log("Process " + _job.WaitPid + " already exited.");
                }

                if (parent != null)
                {
                    using (parent)
                    {
                        if (!IsFromThisInstall(parent.Id))
                        {
                            Log("Process " + _job.WaitPid + " is no longer EmuSAK.");
                        }
                        else if (!parent.WaitForExit(MillisecondsUntil(deadline)))
                        {
                            throw new NoChangesException("EmuSAK did not close within " + timeoutSeconds + " seconds, so the update was cancelled. No files were changed.", true);
                        }
                    }
                }
            }

            // Chromium's helper processes (GPU, renderer, crashpad) also run from RyuSAK.exe and can outlive the
            // main process for a moment. Setup can't replace RyuSAK.exe until they are gone too.
            bool reported = false;
            while (true)
            {
                List<int> running = FindRyuSakProcesses();
                if (running.Count == 0)
                {
                    Log("EmuSAK closed after " + (DateTime.UtcNow - started).TotalSeconds.ToString("0.0", CultureInfo.InvariantCulture) + " seconds.");
                    return;
                }

                if (!reported)
                {
                    Log("Waiting for EmuSAK processes to close: " + string.Join(", ", running) + ".");
                    reported = true;
                }

                if (DateTime.UtcNow >= deadline)
                {
                    throw new NoChangesException("EmuSAK is still running (process " + string.Join(", ", running) + "), so the update was cancelled. No files were changed.", true);
                }

                Thread.Sleep(250);
            }
        }

        private List<int> FindRyuSakProcesses()
        {
            List<int> running = new List<int>();
            int self = Process.GetCurrentProcess().Id;
            foreach (Process process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(_job.LaunchExe)))
            {
                using (process)
                {
                    if (process.Id != self && IsFromThisInstall(process.Id))
                    {
                        running.Add(process.Id);
                    }
                }
            }

            return running;
        }

        private bool IsFromThisInstall(int processId)
        {
            string imagePath = NativeMethods.GetProcessImagePath(processId);
            // If Windows won't say where the process runs from, assume it is this install and keep waiting.
            return imagePath == null || string.Equals(Path.GetFullPath(imagePath), _job.LaunchExe, StringComparison.OrdinalIgnoreCase);
        }

        // Hashes the exact bytes setup will run from: the file stays open with read-only sharing until setup exits.
        private FileStream OpenVerifiedInstaller()
        {
            Report(Steps.Check, 0, 0, _job.InstallerSize, null);
            FileStream stream;
            try
            {
                stream = new FileStream(_job.InstallerPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            }
            catch (Exception error)
            {
                throw new NoChangesException("The downloaded installer could not be opened (" + error.Message + "). No files were changed.", false);
            }

            try
            {
                long length = stream.Length;
                if (_job.InstallerSize > 0 && length != _job.InstallerSize)
                {
                    throw new NoChangesException("The downloaded installer is " + length + " bytes instead of " + _job.InstallerSize + ". No files were changed.", false);
                }

                string actual = Hashing.Sha256Hex(stream, delegate(long read)
                {
                    Report(Steps.Check, Fraction(read, length), read, length, null);
                });
                if (!string.Equals(actual, _job.InstallerSha256, StringComparison.OrdinalIgnoreCase))
                {
                    throw new NoChangesException("The downloaded installer failed its SHA-256 check. No files were changed.", false);
                }

                Log("Verified installer SHA-256 " + actual + ".");
                FinishStep(Steps.Check, length);
                return stream;
            }
            catch
            {
                stream.Dispose();
                throw;
            }
        }

        private void BackUpInstall()
        {
            Report(Steps.Backup, 0, 0, 0, null);
            List<string> files = new List<string>();
            CollectInstallEntries(_installRoot, files, _directoriesBefore);

            long totalBytes = 0;
            long[] sizes = new long[files.Count];
            for (int index = 0; index < files.Count; index++)
            {
                sizes[index] = new FileInfo(files[index]).Length;
                totalBytes += sizes[index];
            }

            if (files.Count > MaxBackupFiles || totalBytes > MaxBackupBytes)
            {
                throw new NoChangesException("The install folder holds " + files.Count + " files (" + (totalBytes / 1048576) + " MB), more than an EmuSAK install should, so it was not backed up. Please update EmuSAK from GitHub instead. No files were changed.", false);
            }

            if (Directory.Exists(_job.BackupDir))
            {
                // Keep the recovery files of an earlier attempt instead of overwriting them.
                string previous = _job.BackupDir + "-" + DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
                Directory.Move(_job.BackupDir, previous);
                Log("Kept the previous backup at " + previous);
            }

            Directory.CreateDirectory(_job.BackupDir);
            long copiedBytes = 0;
            for (int index = 0; index < files.Count; index++)
            {
                string source = files[index];
                string relative = GetRelativePath(source);
                string target = Path.Combine(_job.BackupDir, relative);
                long size = sizes[index];
                long before = copiedBytes;
                InvokeWithRetry(delegate
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(target));
                    NativeMethods.CopyFile(source, target, delegate(long copied)
                    {
                        long done = before + Math.Min(copied, size);
                        Report(Steps.Backup, Fraction(done, totalBytes), done, totalBytes, relative);
                    });
                }, "back up " + relative);
                copiedBytes += size;
                _backedUpFiles.Add(relative);
                _backedUpSet.Add(relative);
                _backedUpSizes[relative] = size;
                Report(Steps.Backup, Fraction(copiedBytes, totalBytes), copiedBytes, totalBytes, relative);
            }

            _backupBytes = totalBytes;
            FinishStep(Steps.Backup, totalBytes);
            Log("Backed up " + files.Count + " files (" + (totalBytes / 1048576) + " MB) to " + _job.BackupDir);
        }

        private void RunInstaller()
        {
            Report(Steps.Install, 0, 0, _backupBytes, null);
            StringBuilder arguments = new StringBuilder("/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOCANCEL /SP- /CLOSEAPPLICATIONS /NORESTARTAPPLICATIONS");
            arguments.Append(" /DIR=").Append(Quote(_job.InstallDir));
            arguments.Append(" /LOG=").Append(Quote(_job.InstallerLogPath));
            if (_job.Portable)
            {
                arguments.Append(" /PORTABLE=1");
            }

            // Setup overwrites its log anyway; the log of an earlier attempt must not be read as this one.
            string followLog = _job.InstallerLogPath;
            try
            {
                DeleteFile(_job.InstallerLogPath);
            }
            catch (Exception error)
            {
                followLog = null;
                Log("Could not remove the previous setup log: " + error.Message);
            }

            Log("Running setup: " + _job.InstallerPath + " " + arguments);
            ProcessStartInfo info = new ProcessStartInfo(_job.InstallerPath, arguments.ToString());
            info.UseShellExecute = false;
            info.WorkingDirectory = Path.GetDirectoryName(_job.InstallerPath);

            using (Process setup = Process.Start(info))
            using (InstallTracker tracker = new InstallTracker(setup, followLog, _installRoot, _backedUpSizes, _backupBytes))
            {
                int timeoutMilliseconds = Math.Max(60, _job.InstallTimeoutSeconds) * 1000;
                // Timed like one long wait for setup: time the PC spends asleep and changes to its clock don't count.
                long started = NativeMethods.AwakeMilliseconds();
                while (!setup.WaitForExit((int)Math.Max(0, Math.Min(100, timeoutMilliseconds - (NativeMethods.AwakeMilliseconds() - started)))))
                {
                    if (NativeMethods.AwakeMilliseconds() - started >= timeoutMilliseconds)
                    {
                        string limit = "Setup did not finish within " + (timeoutMilliseconds / 60000) + " minutes";
                        if (!StopProcessTree(setup))
                        {
                            throw new SetupStillRunningException(limit + " and could not be stopped, so the previous version was not restored while it might still be writing files.");
                        }

                        throw new InvalidOperationException(limit + ", so it was stopped.");
                    }

                    tracker.Poll();
                    Report(Steps.Install, tracker.Fraction, tracker.DoneBytes, tracker.TotalBytes, tracker.CurrentFile);
                }

                tracker.Poll();
                Report(Steps.Install, tracker.Fraction, tracker.DoneBytes, tracker.TotalBytes, tracker.CurrentFile);
                Log("Setup exited with code " + setup.ExitCode + " (" + DescribeSetupExitCode(setup.ExitCode) + ").");
                if (setup.ExitCode != 0)
                {
                    throw new InvalidOperationException("Setup failed: " + DescribeSetupExitCode(setup.ExitCode) + ". Its log is " + _job.InstallerLogPath + ".");
                }
            }
        }

        // Inno Setup's Setup.exe is only a loader: the setup engine that writes the files runs as its child (a .tmp
        // copy in %TEMP%). Killing just the loader would leave the engine writing files during the rollback, so the
        // whole process tree is stopped. Returns false if any of it is still running.
        private bool StopProcessTree(Process root)
        {
            List<Process> tree = new List<Process>();
            tree.Add(root);
            try
            {
                Dictionary<int, int> parents = NativeMethods.GetParentProcessIds();
                for (int index = 0; index < tree.Count; index++)
                {
                    Process parent = tree[index];
                    DateTime parentStarted;
                    if (!TryGetStartTime(parent, out parentStarted))
                    {
                        continue;
                    }

                    foreach (KeyValuePair<int, int> entry in parents)
                    {
                        if (entry.Value != parent.Id || entry.Key == parent.Id)
                        {
                            continue;
                        }

                        Process child;
                        try
                        {
                            child = Process.GetProcessById(entry.Key);
                        }
                        catch (ArgumentException)
                        {
                            continue;
                        }

                        // A recorded parent id can belong to an older process that had the same id; a real child
                        // never started before its parent.
                        DateTime childStarted;
                        if (TryGetStartTime(child, out childStarted) && childStarted >= parentStarted)
                        {
                            tree.Add(child);
                        }
                        else
                        {
                            child.Dispose();
                        }
                    }
                }

                for (int index = tree.Count - 1; index >= 0; index--)
                {
                    Process process = tree[index];
                    try
                    {
                        if (!process.HasExited)
                        {
                            Log("Stopping setup process " + process.Id + " (" + process.ProcessName + ").");
                            process.Kill();
                        }
                    }
                    catch (Exception error)
                    {
                        Log("Could not stop setup process " + process.Id + ": " + error.Message);
                    }
                }

                DateTime deadline = DateTime.UtcNow.AddSeconds(30);
                bool stopped = true;
                foreach (Process process in tree)
                {
                    try
                    {
                        if (!process.WaitForExit(MillisecondsUntil(deadline)))
                        {
                            stopped = false;
                            Log("Setup process " + process.Id + " is still running.");
                        }
                    }
                    catch (Exception error)
                    {
                        stopped = false;
                        Log("Could not confirm that setup process " + process.Id + " exited: " + error.Message);
                    }
                }

                return stopped;
            }
            finally
            {
                // The root belongs to the caller.
                for (int index = 1; index < tree.Count; index++)
                {
                    tree[index].Dispose();
                }
            }
        }

        private static bool TryGetStartTime(Process process, out DateTime started)
        {
            try
            {
                started = process.StartTime;
                return true;
            }
            catch (Exception)
            {
                started = DateTime.MinValue;
                return false;
            }
        }

        // MDPro4 checks a version marker; here it is the product version of the installed program. That is the job's
        // LaunchExe (RyuSAK.exe), or one of the job's other program names if the new version installed that instead.
        private void VerifyInstalledVersion()
        {
            List<string> programs = new List<string>();
            programs.Add(_job.LaunchExe);
            foreach (string name in _job.LaunchExeCandidates)
            {
                programs.Add(Path.Combine(_job.InstallDir, name));
            }

            string firstFound = null;
            string firstFoundVersion = null;
            foreach (string program in programs)
            {
                if (!File.Exists(program))
                {
                    continue;
                }

                string installed = FileVersionInfo.GetVersionInfo(program).ProductVersion;
                if (string.Equals(NormalizeVersion(installed), NormalizeVersion(_job.TargetVersion), StringComparison.OrdinalIgnoreCase))
                {
                    _launchExe = program;
                    Log("Installed version is " + installed + " (" + Path.GetFileName(program) + ").");
                    return;
                }

                if (firstFound == null)
                {
                    firstFound = program;
                    firstFoundVersion = installed;
                }
            }

            if (firstFound == null)
            {
                throw new InvalidOperationException("Setup finished but " + _job.LaunchExe + " is missing.");
            }

            throw new InvalidOperationException("Setup installed version " + (firstFoundVersion ?? "unknown") + " instead of " + _job.TargetVersion + ".");
        }

        private bool RollBack()
        {
            _restoring = true;
            Report(Steps.Install, 0, 0, _backupBytes, null);
            Log("Restoring the previous version...");
            bool restored = true;

            // Remove files the failed install added.
            List<string> current = new List<string>();
            HashSet<string> currentDirectories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                CollectInstallEntries(_installRoot, current, currentDirectories);
            }
            catch (Exception error)
            {
                restored = false;
                Log("Rollback could not list the install folder: " + error.Message);
            }

            foreach (string file in current)
            {
                string relative = GetRelativePath(file);
                if (_backedUpSet.Contains(relative))
                {
                    continue;
                }

                string path = file;
                try
                {
                    InvokeWithRetry(delegate { DeleteFile(path); }, "remove " + relative);
                }
                catch (Exception error)
                {
                    restored = false;
                    Log("Rollback could not remove " + path + ": " + error.Message);
                }
            }

            // Put every file back the way it was before setup ran.
            long restoredBytes = 0;
            for (int index = 0; index < _backedUpFiles.Count; index++)
            {
                string relative = _backedUpFiles[index];
                string source = Path.Combine(_job.BackupDir, relative);
                string target = Path.Combine(_installRoot, relative);
                long size;
                _backedUpSizes.TryGetValue(relative, out size);
                long before = restoredBytes;
                try
                {
                    InvokeWithRetry(delegate
                    {
                        Directory.CreateDirectory(Path.GetDirectoryName(target));
                        if (File.Exists(target))
                        {
                            File.SetAttributes(target, FileAttributes.Normal);
                        }

                        NativeMethods.CopyFile(source, target, delegate(long copied)
                        {
                            long done = before + Math.Min(copied, size);
                            Report(Steps.Install, Fraction(done, _backupBytes), done, _backupBytes, relative);
                        });
                    }, "restore " + relative);
                }
                catch (Exception error)
                {
                    restored = false;
                    Log("Rollback failed for " + target + ": " + error.Message);
                }

                restoredBytes += size;
                Report(Steps.Install, Fraction(restoredBytes, _backupBytes), restoredBytes, _backupBytes, relative);
            }

            // Remove folders the failed install created, deepest first.
            List<string> newDirectories = new List<string>();
            foreach (string directory in currentDirectories)
            {
                if (!_directoriesBefore.Contains(directory))
                {
                    newDirectories.Add(directory);
                }
            }

            newDirectories.Sort(delegate(string left, string right) { return right.Length.CompareTo(left.Length); });
            foreach (string directory in newDirectories)
            {
                string fullPath = Path.Combine(_installRoot, directory);
                try
                {
                    if (Directory.Exists(fullPath) && Directory.GetFileSystemEntries(fullPath).Length == 0)
                    {
                        Directory.Delete(fullPath);
                    }
                }
                catch (Exception error)
                {
                    Log("Rollback could not remove the folder " + fullPath + ": " + error.Message);
                }
            }

            if (restored)
            {
                Log("Rolled back the unsuccessful update.");
                DeleteDirectoryQuietly(_job.BackupDir);
            }

            return restored;
        }

        private void CleanUpAfterSuccess()
        {
            DeleteDirectoryQuietly(_job.BackupDir);
            try
            {
                InvokeWithRetry(delegate { DeleteFile(_job.InstallerPath); }, "remove package " + _job.InstallerPath);
                Log("Removed downloaded package " + _job.InstallerPath);
            }
            catch (Exception error)
            {
                Log("Could not remove " + _job.InstallerPath + ": " + error.Message);
            }
        }

        private void Relaunch()
        {
            Report(Steps.Open, 0, 0, 0, null);
            try
            {
                ProcessStartInfo info = new ProcessStartInfo(_launchExe);
                info.WorkingDirectory = _job.InstallDir;
                info.UseShellExecute = false;
                using (Process process = Process.Start(info))
                {
                    Log("Reopened " + _launchExe);
                    Report(Steps.Open, 0.5, 0, 0, null);
                    if (WaitForReopenedWindow && process != null)
                    {
                        WaitForMainWindow(process);
                    }
                }
            }
            catch (Exception error)
            {
                Log("Could not reopen EmuSAK: " + error.Message);
            }

            Report(Steps.Open, 1, 0, 0, null);
        }

        // Waits, for up to 20 seconds, until the reopened EmuSAK shows its window.
        private static void WaitForMainWindow(Process process)
        {
            DateTime deadline = DateTime.UtcNow.AddSeconds(20);
            try
            {
                while (DateTime.UtcNow < deadline)
                {
                    process.Refresh();
                    if (process.HasExited || process.MainWindowHandle != IntPtr.Zero)
                    {
                        return;
                    }

                    Thread.Sleep(100);
                }
            }
            catch (Exception)
            {
            }
        }

        private void CollectInstallEntries(string directory, List<string> files, HashSet<string> directories)
        {
            foreach (string file in Directory.GetFiles(directory))
            {
                string relative = GetRelativePath(file);
                if (IsExcluded(file, relative))
                {
                    continue;
                }

                if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0)
                {
                    Log("Skipping linked file " + relative);
                    continue;
                }

                files.Add(file);
            }

            foreach (string child in Directory.GetDirectories(directory))
            {
                string relative = GetRelativePath(child);
                if (IsExcluded(child, relative))
                {
                    continue;
                }

                // Never follow junctions or symbolic links out of the install folder.
                if ((File.GetAttributes(child) & FileAttributes.ReparsePoint) != 0)
                {
                    Log("Skipping linked folder " + relative);
                    continue;
                }

                directories.Add(relative);
                CollectInstallEntries(child, files, directories);
            }
        }

        private bool IsExcluded(string fullPath, string relative)
        {
            if ((fullPath.TrimEnd('\\') + "\\").StartsWith(_stagingRoot, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            foreach (string entry in _job.Preserve)
            {
                string preserved = (entry ?? string.Empty).Replace('/', '\\').Trim('\\');
                if (preserved.Length > 0 && (relative.Equals(preserved, StringComparison.OrdinalIgnoreCase) || relative.StartsWith(preserved + "\\", StringComparison.OrdinalIgnoreCase)))
                {
                    return true;
                }
            }

            return false;
        }

        private string GetRelativePath(string fullPath)
        {
            if (!fullPath.StartsWith(_installRoot, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("Refusing to touch a path outside the install directory: " + fullPath);
            }

            return fullPath.Substring(_installRoot.Length);
        }

        private void InvokeWithRetry(Action action, string description)
        {
            for (int attempt = 1; ; attempt++)
            {
                try
                {
                    action();
                    return;
                }
                catch (Exception error)
                {
                    bool transient = error is IOException || error is UnauthorizedAccessException;
                    if (!transient || attempt >= RetryAttempts)
                    {
                        throw;
                    }

                    Log("Retry " + attempt + " failed for " + description + ": " + error.Message);
                    Thread.Sleep(RetryDelayMilliseconds);
                }
            }
        }

        private void DeleteDirectoryQuietly(string path)
        {
            try
            {
                if (!Directory.Exists(path))
                {
                    return;
                }

                foreach (string file in Directory.GetFiles(path, "*", SearchOption.AllDirectories))
                {
                    File.SetAttributes(file, FileAttributes.Normal);
                }

                InvokeWithRetry(delegate { Directory.Delete(path, true); }, "remove " + path);
            }
            catch (Exception error)
            {
                Log("Could not remove " + path + ": " + error.Message);
            }
        }

        private static void DeleteFile(string path)
        {
            if (!File.Exists(path))
            {
                return;
            }

            File.SetAttributes(path, FileAttributes.Normal);
            File.Delete(path);
        }

        private void WriteLock()
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(_job.LockPath));
                string json = "{\"pid\":" + Process.GetCurrentProcess().Id + ",\"startedAt\":\"" + DateTime.UtcNow.ToString(TimestampFormat, CultureInfo.InvariantCulture) + "\"}";
                File.WriteAllText(_job.LockPath, json, new UTF8Encoding(false));
            }
            catch (Exception error)
            {
                Log("Could not write " + _job.LockPath + ": " + error.Message);
            }
        }

        private void DeleteLock()
        {
            try
            {
                DeleteFile(_job.LockPath);
            }
            catch (Exception error)
            {
                Log("Could not remove " + _job.LockPath + ": " + error.Message);
            }
        }

        private void WriteStatus()
        {
            UpdateStatus status = new UpdateStatus();
            status.Schema = "ryusak-update-status-v1";
            status.Result = Outcome;
            status.FromVersion = _job.CurrentVersion;
            status.TargetVersion = _job.TargetVersion;
            status.Message = OutcomeMessage;
            status.LogPath = _job.LogPath;
            status.RecoveryPath = RecoveryPath;
            status.FinishedAt = DateTime.UtcNow.ToString(TimestampFormat, CultureInfo.InvariantCulture);

            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(_job.StatusPath));
                using (MemoryStream buffer = new MemoryStream())
                {
                    new DataContractJsonSerializer(typeof(UpdateStatus)).WriteObject(buffer, status);
                    File.WriteAllBytes(_job.StatusPath, buffer.ToArray());
                }
            }
            catch (Exception error)
            {
                Log("Could not record the update result: " + error.Message);
            }
        }

        private void Report(int step, double fraction, long doneBytes, long totalBytes, string fileName)
        {
            _currentStep = step;
            _latest = new HelperProgress(step, fraction, doneBytes, totalBytes, fileName, _restoring, _outcomeKnown ? Outcome : null, FailedStep);
        }

        private void FinishStep(int step, long bytes)
        {
            Interlocked.Exchange(ref _stepBytes[step], bytes);
        }

        private static double Fraction(long done, long total)
        {
            return total <= 0 ? 1 : Math.Max(0, Math.Min(1, (double)done / total));
        }

        private void Log(string message)
        {
            UpdateLog.Write(_job.LogPath, message);
        }

        private static int MillisecondsUntil(DateTime deadline)
        {
            double remaining = (deadline - DateTime.UtcNow).TotalMilliseconds;
            return remaining <= 0 ? 0 : (int)Math.Min(remaining, int.MaxValue);
        }

        private static string Quote(string value)
        {
            return "\"" + value + "\"";
        }

        private static string NormalizeVersion(string version)
        {
            if (string.IsNullOrEmpty(version))
            {
                return string.Empty;
            }

            string normalized = version.Trim();
            int metadata = normalized.IndexOf('+');
            if (metadata >= 0)
            {
                normalized = normalized.Substring(0, metadata);
            }

            while (normalized.Split('.').Length > 3 && normalized.EndsWith(".0", StringComparison.Ordinal))
            {
                normalized = normalized.Substring(0, normalized.Length - 2);
            }

            return normalized;
        }

        private static string DescribeSetupExitCode(int exitCode)
        {
            switch (exitCode)
            {
                case 0: return "success";
                case 1: return "setup failed to initialize";
                case 2: return "setup was cancelled before installing";
                case 3: return "a fatal error happened while preparing to install";
                case 4: return "a fatal error happened while installing";
                case 5: return "setup was cancelled while installing";
                case 6: return "setup was terminated";
                case 7: return "setup found a problem while preparing to install";
                case 8: return "setup found a problem and needs a restart";
                default: return "unknown exit code";
            }
        }
    }

    // The update window, drawn to match EmuSAK's update dialog: the EmuSAK header, the steps, and one bar for the whole
    // update that only moves forward. Its numbers come from the runner's real progress.
    internal sealed class UpdateWindow : Form
    {
        private enum StepState
        {
            Pending,
            Active,
            Done,
            Failed,
            Skipped
        }

        private const string IconResourceName = "RyuSAK.UpdateHelper.icon.ico";

        // The layout in pixels at 100% scaling.
        private const int WindowWidth = 560;
        private const int HeroHeight = 100;
        private const int Side = 24;
        private const int StepsTop = 114;
        private const int StepHeight = 26;
        private const int HeadTop = 258;
        private const int HeadHeight = 20;
        private const int BarTop = 287;
        private const int BarHeight = 10;
        private const int DetailTop = 306;
        private const int DetailHeight = 18;
        private const int NoteTop = 338;
        private const int BottomPadding = 18;
        private const int ButtonHeight = 30;

        private const TextFormatFlags LineFlags = TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding;
        // For measuring one line: with VerticalCenter, TextRenderer.MeasureText returns a wrong height.
        private const TextFormatFlags MeasureFlags = TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding;
        private const TextFormatFlags WrapFlags = TextFormatFlags.WordBreak | TextFormatFlags.Top | TextFormatFlags.Left | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis;

        // Where each step's share of the bar starts and ends.
        private static readonly double[] StepStart = { 0, 0.02, 0.12, 0.42, 0.96 };
        private static readonly double[] StepEnd = { 0.02, 0.12, 0.42, 0.96, 1 };

        private static readonly Color Background = Color.FromArgb(0x16, 0x16, 0x16);
        private static readonly Color CaptionColor = Color.FromArgb(0x1D, 0x1D, 0x1D);
        private static readonly Color TextColor = Color.FromArgb(0xEF, 0xEF, 0xEF);
        private static readonly Color SecondaryText = Color.FromArgb(0xAB, 0xAB, 0xAB);
        private static readonly Color DimText = Color.FromArgb(0x80, 0x80, 0x80);
        private static readonly Color SkippedText = Color.FromArgb(0x55, 0x55, 0x55);
        private static readonly Color FailedText = Color.FromArgb(0xFF, 0xB3, 0xBC);
        private static readonly Color PendingRing = Color.FromArgb(0x45, 0x45, 0x45);
        private static readonly Color Track = Color.FromArgb(0x29, 0x29, 0x29);
        private static readonly Color Blue = Color.FromArgb(0x44, 0x8A, 0xFF);
        private static readonly Color BlueLow = Color.FromArgb(0x2B, 0x63, 0xD9);
        private static readonly Color BlueHigh = Color.FromArgb(0x8A, 0xB4, 0xFF);
        private static readonly Color Green = Color.FromArgb(0x5F, 0xD3, 0x8D);
        private static readonly Color GreenLow = Color.FromArgb(0x2E, 0x9E, 0x5F);
        private static readonly Color Red = Color.FromArgb(0xFF, 0x4F, 0x61);
        private static readonly Color RedLow = Color.FromArgb(0xC2, 0x36, 0x46);
        private static readonly Color CheckInk = Color.FromArgb(0x0D, 0x24, 0x16);
        private static readonly Color Cyan = Color.FromArgb(0x1E, 0xC8, 0xFF);
        private static readonly Color HeroName = Color.FromArgb(0xEE, 0xF0, 0xF4);
        private static readonly Color HeroSubtitle = Color.FromArgb(0xA9, 0xAE, 0xBA);
        private static readonly Color ChipText = Color.FromArgb(0xBE, 0xBE, 0xC8);
        private static readonly Color NewChipText = Color.FromArgb(0xDB, 0xE7, 0xFF);
        private static readonly Color ButtonFace = Color.FromArgb(0x2B, 0x2B, 0x2B);
        private static readonly Color ButtonBorder = Color.FromArgb(0x4A, 0x4A, 0x4A);

        private readonly UpdateRunner _runner;
        private readonly UpdateJob _job;
        private readonly HelperText _text;
        private readonly Action _releaseInstallLock;
        private readonly float _scale;
        private readonly bool _animate;
        private readonly Stopwatch _clock = Stopwatch.StartNew();
        private readonly System.Windows.Forms.Timer _timer = new System.Windows.Forms.Timer();
        private readonly TaskbarProgress _taskbar = new TaskbarProgress();
        private readonly StepState[] _states = new StepState[Steps.Count];
        private readonly string[] _stepDetails = new string[Steps.Count];
        private readonly List<Font> _fonts = new List<Font>();
        private readonly Font _stepFont;
        private readonly Font _activeStepFont;
        private readonly Font _skippedStepFont;
        private readonly Font _headFont;
        private readonly Font _detailFont;
        private readonly Font _noteFont;
        private readonly Font _messageFont;
        private readonly Font _subtitleFont;
        private readonly Font _chipFont;
        private readonly Font _nameFont;
        private readonly Button _openLog;
        private readonly Button _openBackup;
        private readonly Button _close;
        private readonly Image _logo;
        private Bitmap _hero;
        private HelperProgress _applied;
        private bool _running = true;
        private bool _restoring;
        private bool _failed;
        private bool _succeeded;
        private bool _busy = true;
        private double _target;
        private double _value;
        private double _lastTick;
        private string _subtitle;
        private string _what;
        private string _left = string.Empty;
        private string _right = string.Empty;
        private string _note;
        private string _message;
        private int _noteHeight;
        private int _messageHeight;

        public UpdateWindow(UpdateRunner runner, UpdateJob job, Action releaseInstallLock)
        {
            _runner = runner;
            _job = job;
            _text = job.Text ?? new HelperText();
            _releaseInstallLock = releaseInstallLock;
            _runner.WaitForReopenedWindow = true;
            using (Graphics screen = Graphics.FromHwnd(IntPtr.Zero))
            {
                _scale = Math.Max(1f, screen.DpiX / 96f);
            }

            _animate = NativeMethods.AnimationsEnabled();
            _stepFont = MakeFont("Segoe UI", 13.5f, FontStyle.Regular);
            _activeStepFont = MakeFont("Segoe UI Semibold", 13.5f, FontStyle.Regular);
            _skippedStepFont = MakeFont("Segoe UI", 13.5f, FontStyle.Strikeout);
            _headFont = MakeFont("Segoe UI Semibold", 14.5f, FontStyle.Regular);
            _detailFont = MakeFont("Segoe UI", 12.5f, FontStyle.Regular);
            _noteFont = MakeFont("Segoe UI", 12f, FontStyle.Regular);
            _messageFont = MakeFont("Segoe UI", 13f, FontStyle.Regular);
            _subtitleFont = MakeFont("Segoe UI", 13.5f, FontStyle.Regular);
            _chipFont = MakeFont("Segoe UI", 12.5f, FontStyle.Regular);
            _nameFont = MakeFont("Segoe UI Black", 30f, FontStyle.Italic);

            SuspendLayout();
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            AutoScaleMode = AutoScaleMode.None;
            Font = MakeFont("Segoe UI", 13f, FontStyle.Regular);
            Text = HelperText.Pick(_text.WindowTitle, "EmuSAK Update");
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Background;
            ForeColor = TextColor;
            Icon = LoadWindowIcon(job);
            _logo = LoadLogo(job);

            _subtitle = HelperText.Format(_text.Subtitle, "Updating to version {0}", job.TargetVersion);
            _note = HelperText.Pick(_text.Note, "EmuSAK opens again when it's done. If anything goes wrong, the backup is put back.");
            _states[Steps.Wait] = StepState.Active;
            _what = StepText(Steps.Wait, false);
            _noteHeight = MeasureWrapped(_note, _noteFont, S(WindowWidth - 2 * Side), 3);
            ClientSize = new Size(S(WindowWidth), S(NoteTop) + _noteHeight + S(BottomPadding));

            _openLog = MakeButton(HelperText.Pick(_text.OpenLog, "Open log"), false);
            _openLog.Click += delegate { OpenPath(_job.LogPath); };
            _openBackup = MakeButton(HelperText.Pick(_text.OpenBackup, "Open backup folder"), false);
            _openBackup.Click += delegate { OpenPath(_runner.RecoveryPath); };
            _close = MakeButton(HelperText.Pick(_text.Close, "Close"), true);
            _close.Click += delegate { Close(); };
            ResumeLayout(false);

            _timer.Interval = 15;
            _timer.Tick += OnTick;
            FormClosing += OnFormClosing;
            Shown += delegate
            {
                _timer.Start();
                StartRunner();
            };
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            NativeMethods.UseDarkTitleBar(Handle, CaptionColor);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            int width = ClientSize.Width;
            if (e.ClipRectangle.IntersectsWith(new Rectangle(0, 0, width, S(HeroHeight))))
            {
                DrawHero(g);
            }

            if (e.ClipRectangle.IntersectsWith(new Rectangle(0, S(StepsTop), width, S(StepHeight * Steps.Count))))
            {
                DrawSteps(g);
            }

            DrawHead(g);
            if (_message != null)
            {
                DrawMessage(g);
            }
            else
            {
                DrawBar(g);
                DrawDetail(g);
                DrawNote(g);
            }

            base.OnPaint(e);
        }

        protected override void Dispose(bool disposing)
        {
            base.Dispose(disposing);
            if (!disposing)
            {
                return;
            }

            _timer.Dispose();
            _taskbar.Dispose();
            if (_hero != null)
            {
                _hero.Dispose();
            }

            if (_logo != null)
            {
                _logo.Dispose();
            }

            foreach (Font font in _fonts)
            {
                font.Dispose();
            }
        }

        private void StartRunner()
        {
            Thread worker = new Thread(delegate()
            {
                try
                {
                    _runner.Run();
                }
                catch (Exception error)
                {
                    UpdateLog.Write(_job.LogPath, "Unexpected helper error: " + error);
                }

                try
                {
                    BeginInvoke((Action)OnFinished);
                }
                catch (InvalidOperationException)
                {
                }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        private void OnTick(object sender, EventArgs e)
        {
            HelperProgress latest = _runner.LatestProgress;
            bool changed = false;
            if (latest != null && !ReferenceEquals(latest, _applied))
            {
                _applied = latest;
                Apply(latest);
                changed = true;
            }

            double now = _clock.Elapsed.TotalSeconds;
            double elapsed = Math.Max(0, Math.Min(0.1, now - _lastTick));
            _lastTick = now;
            double previous = _value;
            if (_animate && _value < _target)
            {
                // Glides to the real value, so a jump of a few percent reads as movement.
                _value += (_target - _value) * (1 - Math.Exp(-elapsed / 0.12));
                if (_target - _value < 0.0005)
                {
                    _value = _target;
                }
            }
            else
            {
                _value = _target;
            }

            ShowOnTaskbar();
            if (changed)
            {
                Invalidate();
            }
            else if (_animate || _value != previous)
            {
                Invalidate(new Rectangle(0, S(HeadTop), ClientSize.Width, S(DetailTop - HeadTop)));
                Invalidate(new Rectangle(S(Side - 6), S(StepsTop), S(30), S(StepHeight * Steps.Count)));
            }
        }

        private void Apply(HelperProgress progress)
        {
            if (progress.Restoring && !_restoring)
            {
                StartRestoring();
            }

            ApplyOutcome(progress.Outcome, progress.FailedStep);
            int step = Math.Max(0, Math.Min(Steps.Count - 1, progress.Step));
            for (int index = 0; index < step; index++)
            {
                if (_states[index] == StepState.Pending || _states[index] == StepState.Active)
                {
                    Complete(index);
                }
            }

            if (_states[step] == StepState.Pending)
            {
                _states[step] = StepState.Active;
            }

            // EmuSAK's window is up: after a success, and also after the previous version was put back.
            if (step == Steps.Open && progress.Fraction >= 1 && _states[step] == StepState.Active)
            {
                Complete(step);
            }

            string megabytes = progress.TotalBytes > 0
                ? HelperText.Format(_text.Megabytes, "{0} of {1} MB", Megabytes(progress.DoneBytes), Megabytes(progress.TotalBytes))
                : string.Empty;
            if (_restoring)
            {
                if (step == Steps.Install)
                {
                    _target = Math.Max(_target, Clamp(progress.Fraction));
                    _left = megabytes;
                    _right = progress.FileName ?? string.Empty;
                }
                else
                {
                    _target = 1;
                    _left = string.Empty;
                    _right = string.Empty;
                }

                return;
            }

            if (_failed)
            {
                return;
            }

            _busy = progress.Fraction < 0;
            _target = Math.Max(_target, StepStart[step] + (StepEnd[step] - StepStart[step]) * Clamp(progress.Fraction));
            _left = string.Empty;
            _right = string.Empty;
            switch (step)
            {
                case Steps.Check:
                    _what = StepText(step, false);
                    _left = megabytes;
                    _right = "SHA-256";
                    break;
                case Steps.Backup:
                    _what = StepText(step, false);
                    _left = megabytes;
                    _right = progress.FileName ?? string.Empty;
                    break;
                case Steps.Install:
                    if (progress.FileName == null && progress.DoneBytes == 0)
                    {
                        _what = HelperText.Pick(_text.StartingInstaller, "Starting the installer");
                    }
                    else
                    {
                        _what = HelperText.Pick(_text.InstallingFiles, "Installing files");
                        _left = megabytes;
                        _right = progress.FileName ?? string.Empty;
                    }

                    break;
                default:
                    _what = StepText(step, false);
                    break;
            }
        }

        // The install failed and the backup is being put back: the bar starts again from the left, in red.
        private void StartRestoring()
        {
            _restoring = true;
            MarkFailure(Steps.Install);
            _what = HelperText.Pick(_text.Restoring, "Putting the previous version back");
            _left = string.Empty;
            _right = string.Empty;
            _value = 0;
            _target = 0;
        }

        private void ApplyOutcome(string outcome, int failedStep)
        {
            if (outcome == null || outcome == "success")
            {
                return;
            }

            if (outcome == "rolled-back" && !_restoring)
            {
                // The previous version came back before the window saw it happen.
                StartRestoring();
                _target = 1;
            }

            if (!_failed)
            {
                MarkFailure(failedStep);
                _what = outcome == "aborted"
                    ? HelperText.Pick(_text.CancelledHeading, "Update cancelled")
                    : HelperText.Pick(_text.FailedHeading, "EmuSAK couldn't be updated");
            }
        }

        private void MarkFailure(int failedStep)
        {
            if (_failed)
            {
                return;
            }

            _failed = true;
            _busy = false;
            _subtitle = HelperText.Pick(_text.FailedSubtitle, "The update didn't finish");
            int step = failedStep >= 0 && failedStep < Steps.Count ? failedStep : ActiveStep();
            for (int index = 0; index < Steps.Count; index++)
            {
                if (index < step)
                {
                    if (_states[index] != StepState.Done)
                    {
                        Complete(index);
                    }
                }
                else if (index == step)
                {
                    _states[index] = StepState.Failed;
                }
                else if (index != Steps.Open)
                {
                    _states[index] = StepState.Skipped;
                }
            }
        }

        private int ActiveStep()
        {
            for (int index = 0; index < Steps.Count; index++)
            {
                if (_states[index] != StepState.Done)
                {
                    return index;
                }
            }

            return Steps.Count - 1;
        }

        private void Complete(int step)
        {
            _states[step] = StepState.Done;
            long bytes = _runner.GetStepBytes(step);
            if (bytes <= 0)
            {
                return;
            }

            if (step == Steps.Check)
            {
                _stepDetails[step] = HelperText.Format(_text.CheckedDetail, "{0} MB, matches the release", ShortMegabytes(bytes));
            }
            else if (step == Steps.Backup)
            {
                _stepDetails[step] = HelperText.Format(_text.BackedUpDetail, "{0} MB", ShortMegabytes(bytes));
            }
        }

        private string StepText(int step, bool done)
        {
            switch (step)
            {
                case Steps.Wait:
                    return done ? HelperText.Pick(_text.Closed, "EmuSAK closed") : HelperText.Pick(_text.Waiting, "Waiting for EmuSAK to close");
                case Steps.Check:
                    return done ? HelperText.Pick(_text.Checked, "Update checked") : HelperText.Pick(_text.Checking, "Checking the update");
                case Steps.Backup:
                    return done ? HelperText.Pick(_text.BackedUp, "Current version backed up") : HelperText.Pick(_text.BackingUp, "Backing up the current version");
                case Steps.Install:
                    return done
                        ? HelperText.Format(_text.Installed, "EmuSAK {0} installed", _job.TargetVersion)
                        : HelperText.Format(_text.Installing, "Installing EmuSAK {0}", _job.TargetVersion);
                default:
                    return done ? HelperText.Pick(_text.Opened, "EmuSAK opened") : HelperText.Pick(_text.Opening, "Opening EmuSAK");
            }
        }

        private void OnFinished()
        {
            _running = false;
            try
            {
                _releaseInstallLock();
            }
            catch (Exception)
            {
            }

            HelperProgress latest = _runner.LatestProgress;
            if (latest != null && !ReferenceEquals(latest, _applied))
            {
                _applied = latest;
                Apply(latest);
            }

            if (_runner.Outcome == "success")
            {
                for (int step = 0; step < Steps.Count; step++)
                {
                    if (_states[step] != StepState.Done)
                    {
                        Complete(step);
                    }
                }

                _succeeded = true;
                _busy = false;
                _target = 1;
                _what = HelperText.Format(_text.Finished, "EmuSAK {0} is installed", _job.TargetVersion);
                _left = string.Empty;
                _right = string.Empty;
                _note = string.Empty;
                CloseSoon(1500);
            }
            else
            {
                ApplyOutcome(_runner.Outcome, _runner.FailedStep);
                if (_runner.KeepWindowOpen)
                {
                    ShowFailure();
                }
                else
                {
                    CloseSoon(1500);
                }
            }

            Invalidate();
        }

        // EmuSAK isn't reopened, so the window says what happened and stays until it is closed.
        private void ShowFailure()
        {
            _timer.Stop();
            if (_states[Steps.Open] != StepState.Done)
            {
                _states[Steps.Open] = StepState.Skipped;
            }

            _busy = false;
            _what = _runner.Outcome == "aborted"
                ? HelperText.Pick(_text.CancelledHeading, "Update cancelled")
                : HelperText.Pick(_text.FailedHeading, "EmuSAK couldn't be updated");
            _message = _runner.RecoveryPath != null
                ? HelperText.Pick(_text.Recovery, "The update failed and some files couldn't be restored. The original files are in the backup folder.")
                : _runner.OutcomeMessage ?? string.Empty;
            _messageHeight = MeasureWrapped(_message, _messageFont, S(WindowWidth - 2 * Side), 8);

            int buttonsTop = S(BarTop) + _messageHeight + S(16);
            List<Button> buttons = new List<Button>();
            buttons.Add(_close);
            if (_runner.RecoveryPath != null)
            {
                buttons.Add(_openBackup);
            }

            buttons.Add(_openLog);
            int right = S(WindowWidth - Side);
            foreach (Button button in buttons)
            {
                button.Location = new Point(right - button.Width, buttonsTop);
                button.Visible = true;
                right -= button.Width + S(8);
            }

            ClientSize = new Size(ClientSize.Width, buttonsTop + S(ButtonHeight) + S(BottomPadding));
            Rectangle screen = Screen.FromControl(this).WorkingArea;
            if (Bottom > screen.Bottom)
            {
                Top = Math.Max(screen.Top, screen.Bottom - Height);
            }

            AcceptButton = _close;
            CancelButton = _close;
            _taskbar.Show(Handle, TaskbarProgress.Error, 1);
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
            }

            Activate();
            _close.Focus();
        }

        private void CloseSoon(int milliseconds)
        {
            System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
            timer.Interval = milliseconds;
            timer.Tick += delegate
            {
                timer.Stop();
                timer.Dispose();
                Close();
            };
            timer.Start();
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (_running && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
            }
        }

        private void ShowOnTaskbar()
        {
            if (!IsHandleCreated)
            {
                return;
            }

            int state = _restoring || _failed ? TaskbarProgress.Error : _busy ? TaskbarProgress.Busy : TaskbarProgress.Normal;
            _taskbar.Show(Handle, state, _value);
        }

        private void DrawHero(Graphics g)
        {
            if (_hero == null)
            {
                _hero = RenderHero();
            }

            GraphicsState saved = g.Save();
            g.InterpolationMode = InterpolationMode.NearestNeighbor;
            g.PixelOffsetMode = PixelOffsetMode.Half;
            g.DrawImage(_hero, new Rectangle(0, 0, _hero.Width, _hero.Height), 0, 0, _hero.Width, _hero.Height, GraphicsUnit.Pixel);
            g.Restore(saved);

            // Text is measured and drawn on the window's own surface; a bitmap's device context measures it differently.
            const TextFormatFlags flags = TextFormatFlags.SingleLine | TextFormatFlags.Top | TextFormatFlags.Left | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding | TextFormatFlags.NoClipping;
            int height = S(HeroHeight);
            int width = S(WindowWidth);

            // The versions, bottom right: "1.8.0 -> 1.8.1".
            int chipTextHeight = TextRenderer.MeasureText(g, "0", _chipFont, Size.Empty, flags).Height;
            int chipHeight = chipTextHeight + S(6) + 2;
            int chipTop = height - S(14) - chipHeight;
            int left = DrawChip(g, _job.TargetVersion, width - S(20), chipTop, chipHeight, chipTextHeight, Color.FromArgb(56, 0x44, 0x8A, 0xFF), Color.FromArgb(166, 0x44, 0x8A, 0xFF), NewChipText);
            if (!string.IsNullOrEmpty(_job.CurrentVersion))
            {
                Size arrow = TextRenderer.MeasureText(g, "\u2192", _chipFont, Size.Empty, flags);
                int arrowLeft = left - S(7) - arrow.Width;
                TextRenderer.DrawText(g, "\u2192", _chipFont, new Rectangle(arrowLeft, chipTop + (chipHeight - arrow.Height) / 2, arrow.Width, arrow.Height), ChipText, flags);
                left = DrawChip(g, _job.CurrentVersion, arrowLeft - S(7), chipTop, chipHeight, chipTextHeight, Color.FromArgb(20, 255, 255, 255), Color.FromArgb(36, 255, 255, 255), ChipText);
            }

            // "Emu" and a cyan "SAK" on a 30 px line, 5 px gap, then the subtitle on an 18 px line; centred on the logo.
            int textLeft = S(22 + 56 + 14);
            int blockTop = (height - S(53)) / 2;
            Size emu = TextRenderer.MeasureText(g, "Emu", _nameFont, Size.Empty, flags);
            Size sak = TextRenderer.MeasureText(g, "SAK", _nameFont, Size.Empty, flags);
            int nameTop = blockTop + (S(30) - emu.Height) / 2;
            TextRenderer.DrawText(g, "Emu", _nameFont, new Rectangle(textLeft, nameTop, emu.Width, emu.Height), HeroName, flags);
            TextRenderer.DrawText(g, "SAK", _nameFont, new Rectangle(textLeft + emu.Width, nameTop, sak.Width, sak.Height), Cyan, flags);

            int subtitleHeight = TextRenderer.MeasureText(g, "Ag", _subtitleFont, Size.Empty, flags).Height;
            Rectangle subtitle = new Rectangle(textLeft, blockTop + S(35) + (S(18) - subtitleHeight) / 2, Math.Max(0, left - S(16) - textLeft), subtitleHeight);
            TextRenderer.DrawText(g, _subtitle, _subtitleFont, subtitle, HeroSubtitle, flags | TextFormatFlags.EndEllipsis);
        }

        // The header's background and logo; its text is drawn over it on every paint.
        private Bitmap RenderHero()
        {
            int width = S(WindowWidth);
            int height = S(HeroHeight);
            Bitmap hero = new Bitmap(width, height, PixelFormat.Format24bppRgb);
            using (Graphics g = Graphics.FromImage(hero))
            {
                Rectangle area = new Rectangle(0, 0, width, height);
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                using (LinearGradientBrush brush = new LinearGradientBrush(area, Color.Black, Color.Black, 28f))
                {
                    ColorBlend blend = new ColorBlend(3);
                    blend.Colors = new[] { Color.FromArgb(0x0A, 0x11, 0x24), Color.FromArgb(0x0F, 0x1D, 0x42), Color.FromArgb(0x14, 0x30, 0x6F) };
                    blend.Positions = new[] { 0f, 0.55f, 1f };
                    brush.InterpolationColors = blend;
                    g.FillRectangle(brush, area);
                }

                // Faint diagonal lines, 27 px apart.
                GraphicsState saved = g.Save();
                g.RotateTransform(28);
                using (Pen pen = new Pen(Color.FromArgb(9, 255, 255, 255), _scale))
                {
                    for (float x = 26 * _scale - height; x < width + height; x += 27 * _scale)
                    {
                        g.DrawLine(pen, x, -width, x, width + height);
                    }
                }

                g.Restore(saved);
                FillGlow(g, 375, 25, 107, Color.FromArgb(107, 0x1E, 0xC8, 0xFF));
                FillGlow(g, 500, 90, 112, Color.FromArgb(97, 0xFF, 0x4F, 0x61));
                FillCut(g, 408.5f, 60, Color.FromArgb(230, 0x1E, 0xC8, 0xFF));
                FillCut(g, 426.5f, 60, Color.FromArgb(204, 0xFF, 0x4F, 0x61));

                int iconSize = S(56);
                int iconLeft = S(22);
                int iconTop = (height - iconSize) / 2;
                if (_logo != null)
                {
                    int blur = Math.Max(1, (int)Math.Round(4.5f * _scale));
                    int pad = blur * 3 + 2;
                    using (Bitmap shadow = MakeShadow(_logo, iconSize, blur, pad))
                    {
                        g.DrawImage(shadow, new Rectangle(iconLeft - pad, iconTop - pad + S(4), shadow.Width, shadow.Height));
                    }

                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.DrawImage(_logo, new Rectangle(iconLeft, iconTop, iconSize, iconSize));
                }
            }

            return hero;
        }

        private int DrawChip(Graphics g, string text, int right, int top, int height, int textHeight, Color fill, Color border, Color textColor)
        {
            const TextFormatFlags flags = TextFormatFlags.SingleLine | TextFormatFlags.Top | TextFormatFlags.Left | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding | TextFormatFlags.NoClipping;
            int textWidth = TextRenderer.MeasureText(g, text, _chipFont, Size.Empty, flags).Width;
            int width = textWidth + S(20) + 2;
            Rectangle chip = new Rectangle(right - width, top, width, height);
            GraphicsState saved = g.Save();
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            using (GraphicsPath path = Pill(chip))
            using (SolidBrush brush = new SolidBrush(fill))
            {
                g.FillPath(brush, path);
            }

            float inset = _scale / 2;
            using (GraphicsPath outline = Pill(new RectangleF(chip.Left + inset, chip.Top + inset, chip.Width - _scale, chip.Height - _scale)))
            using (Pen pen = new Pen(border, _scale))
            {
                g.DrawPath(pen, outline);
            }

            g.Restore(saved);
            TextRenderer.DrawText(g, text, _chipFont, new Rectangle(chip.Left + (chip.Width - textWidth) / 2, top + (height - textHeight) / 2, textWidth, textHeight), textColor, flags);
            return chip.Left;
        }

        private void FillGlow(Graphics g, float centerX, float centerY, float radius, Color color)
        {
            float x = centerX * _scale;
            float y = centerY * _scale;
            float r = radius * _scale;
            using (GraphicsPath path = new GraphicsPath())
            {
                path.AddEllipse(x - r, y - r, r * 2, r * 2);
                using (PathGradientBrush brush = new PathGradientBrush(path))
                {
                    brush.CenterPoint = new PointF(x, y);
                    brush.CenterColor = color;
                    brush.SurroundColors = new[] { Color.FromArgb(0, color) };
                    g.FillPath(brush, path);
                }
            }
        }

        // A thin bright line at the header's 28 degree angle, fading downwards.
        private void FillCut(Graphics g, float centerX, float centerY, Color color)
        {
            GraphicsState saved = g.Save();
            g.TranslateTransform(centerX * _scale, centerY * _scale);
            g.RotateTransform(28);
            RectangleF cut = new RectangleF(-1.5f * _scale, -90 * _scale, 3 * _scale, 180 * _scale);
            using (LinearGradientBrush brush = new LinearGradientBrush(new PointF(0, cut.Top - 1), new PointF(0, cut.Bottom + 1), color, Color.FromArgb(0, color)))
            {
                g.FillRectangle(brush, cut);
            }

            g.Restore(saved);
        }

        // The logo's soft drop shadow: its outline in black, blurred.
        private static Bitmap MakeShadow(Image logo, int size, int blur, int pad)
        {
            Bitmap shadow = new Bitmap(size + pad * 2, size + pad * 2, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(shadow))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(logo, new Rectangle(pad, pad, size, size));
            }

            Rectangle area = new Rectangle(0, 0, shadow.Width, shadow.Height);
            BitmapData data = shadow.LockBits(area, ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
            try
            {
                byte[] pixels = new byte[data.Stride * area.Height];
                Marshal.Copy(data.Scan0, pixels, 0, pixels.Length);
                float[] alpha = new float[area.Width * area.Height];
                for (int y = 0; y < area.Height; y++)
                {
                    for (int x = 0; x < area.Width; x++)
                    {
                        alpha[y * area.Width + x] = pixels[y * data.Stride + x * 4 + 3];
                    }
                }

                for (int pass = 0; pass < 3; pass++)
                {
                    BoxBlur(alpha, area.Width, area.Height, blur);
                }

                for (int y = 0; y < area.Height; y++)
                {
                    for (int x = 0; x < area.Width; x++)
                    {
                        int offset = y * data.Stride + x * 4;
                        pixels[offset] = 0;
                        pixels[offset + 1] = 0;
                        pixels[offset + 2] = 0;
                        pixels[offset + 3] = (byte)Math.Min(255f, alpha[y * area.Width + x] * 0.55f);
                    }
                }

                Marshal.Copy(pixels, 0, data.Scan0, pixels.Length);
            }
            finally
            {
                shadow.UnlockBits(data);
            }

            return shadow;
        }

        private static void BoxBlur(float[] values, int width, int height, int radius)
        {
            float[] rows = new float[values.Length];
            float scale = 1f / (radius * 2 + 1);
            for (int y = 0; y < height; y++)
            {
                int row = y * width;
                float sum = 0;
                for (int x = -radius; x <= radius; x++)
                {
                    sum += values[row + Math.Max(0, Math.Min(width - 1, x))];
                }

                for (int x = 0; x < width; x++)
                {
                    rows[row + x] = sum * scale;
                    sum += values[row + Math.Min(width - 1, x + radius + 1)] - values[row + Math.Max(0, x - radius)];
                }
            }

            for (int x = 0; x < width; x++)
            {
                float sum = 0;
                for (int y = -radius; y <= radius; y++)
                {
                    sum += rows[Math.Max(0, Math.Min(height - 1, y)) * width + x];
                }

                for (int y = 0; y < height; y++)
                {
                    values[y * width + x] = sum * scale;
                    sum += rows[Math.Min(height - 1, y + radius + 1) * width + x] - rows[Math.Max(0, y - radius) * width + x];
                }
            }
        }

        private void DrawSteps(Graphics g)
        {
            double time = _clock.Elapsed.TotalSeconds;
            int right = S(WindowWidth - Side);
            int textLeft = S(Side + 18 + 11);
            for (int step = 0; step < Steps.Count; step++)
            {
                StepState state = _states[step];
                Rectangle row = new Rectangle(textLeft, S(StepsTop + StepHeight * step), right - textLeft, S(StepHeight));
                DrawStepIcon(g, S(Side), row.Top + row.Height / 2f, state, time);

                int labelRight = right;
                string detail = state == StepState.Done ? _stepDetails[step] : null;
                if (!string.IsNullOrEmpty(detail))
                {
                    int detailWidth = TextRenderer.MeasureText(g, detail, _stepFont, Size.Empty, MeasureFlags).Width + 1;
                    TextRenderer.DrawText(g, detail, _stepFont, new Rectangle(right - detailWidth, row.Top, detailWidth, row.Height), DimText, LineFlags | TextFormatFlags.Right);
                    labelRight = right - detailWidth - S(12);
                }

                Font font = state == StepState.Active ? _activeStepFont : state == StepState.Skipped ? _skippedStepFont : _stepFont;
                Color color = state == StepState.Active ? TextColor
                    : state == StepState.Done ? SecondaryText
                    : state == StepState.Failed ? FailedText
                    : state == StepState.Skipped ? SkippedText
                    : DimText;
                Rectangle label = new Rectangle(row.Left, row.Top, Math.Max(0, labelRight - row.Left), row.Height);
                TextRenderer.DrawText(g, StepText(step, state == StepState.Done), font, label, color, LineFlags | TextFormatFlags.Left | TextFormatFlags.EndEllipsis);
            }
        }

        private void DrawStepIcon(Graphics g, float left, float centerY, StepState state, double time)
        {
            float size = 18 * _scale;
            float stroke = 2 * _scale;
            RectangleF circle = new RectangleF(left, centerY - size / 2, size, size);
            RectangleF ring = new RectangleF(circle.X + stroke / 2, circle.Y + stroke / 2, size - stroke, size - stroke);
            GraphicsState saved = g.Save();
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            if (state == StepState.Done)
            {
                using (SolidBrush brush = new SolidBrush(Green))
                {
                    g.FillEllipse(brush, circle);
                }

                using (Pen pen = new Pen(CheckInk, 1.8f * _scale))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    g.DrawLines(pen, new[] { At(circle, 5.2f, 9.3f), At(circle, 7.9f, 12f), At(circle, 12.9f, 6.5f) });
                }
            }
            else if (state == StepState.Failed)
            {
                using (SolidBrush brush = new SolidBrush(Red))
                {
                    g.FillEllipse(brush, circle);
                }

                using (Pen pen = new Pen(Color.White, 1.8f * _scale))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    g.DrawLine(pen, At(circle, 6.2f, 6.2f), At(circle, 11.8f, 11.8f));
                    g.DrawLine(pen, At(circle, 11.8f, 6.2f), At(circle, 6.2f, 11.8f));
                }
            }
            else if (state == StepState.Active)
            {
                float halo = 4 * _scale;
                using (SolidBrush brush = new SolidBrush(Color.FromArgb(51, Blue)))
                {
                    g.FillEllipse(brush, circle.X - halo, circle.Y - halo, size + halo * 2, size + halo * 2);
                }

                using (SolidBrush brush = new SolidBrush(Background))
                {
                    g.FillEllipse(brush, circle);
                }

                using (Pen pen = new Pen(Blue, stroke))
                {
                    g.DrawEllipse(pen, ring);
                }

                // The dot in the middle breathes, like the dialog's.
                double wave = _animate ? 0.5 - 0.5 * Math.Cos(time / 1.4 * 2 * Math.PI) : 0;
                float dot = (float)(7 * _scale * (1 - 0.4 * wave));
                using (SolidBrush brush = new SolidBrush(Color.FromArgb((int)(255 * (1 - 0.4 * wave)), Blue)))
                {
                    g.FillEllipse(brush, circle.X + (size - dot) / 2, centerY - dot / 2, dot, dot);
                }
            }
            else
            {
                using (Pen pen = new Pen(PendingRing, stroke))
                {
                    g.DrawEllipse(pen, ring);
                }
            }

            g.Restore(saved);
        }

        private PointF At(RectangleF circle, float x, float y)
        {
            return new PointF(circle.X + x * _scale, circle.Y + y * _scale);
        }

        private void DrawHead(Graphics g)
        {
            Rectangle head = new Rectangle(S(Side), S(HeadTop), S(WindowWidth - 2 * Side), S(HeadHeight));
            bool showPercent = !_busy && _message == null && (!_failed || _restoring);
            int percentWidth = 0;
            if (showPercent)
            {
                string percent = Percent(_value);
                percentWidth = TextRenderer.MeasureText(g, percent, _headFont, Size.Empty, MeasureFlags).Width + 1;
                TextRenderer.DrawText(g, percent, _headFont, new Rectangle(head.Right - percentWidth, head.Top, percentWidth, head.Height), TextColor, LineFlags | TextFormatFlags.Right);
            }

            int whatWidth = head.Width - (percentWidth > 0 ? percentWidth + S(12) : 0);
            TextRenderer.DrawText(g, _what ?? string.Empty, _headFont, new Rectangle(head.Left, head.Top, whatWidth, head.Height), TextColor, LineFlags | TextFormatFlags.Left | TextFormatFlags.EndEllipsis);
        }

        private void DrawBar(Graphics g)
        {
            Rectangle bar = new Rectangle(S(Side), S(BarTop), S(WindowWidth - 2 * Side), S(BarHeight));
            GraphicsState saved = g.Save();
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            using (GraphicsPath track = Pill(bar))
            {
                using (SolidBrush brush = new SolidBrush(Track))
                {
                    g.FillPath(brush, track);
                }

                g.SetClip(track, CombineMode.Intersect);
                bool red = _restoring || _failed;
                Color low = _succeeded ? GreenLow : red ? RedLow : BlueLow;
                Color high = _succeeded ? Green : red ? Red : BlueHigh;
                Color middle = _succeeded || red ? Mix(low, high, 0.65f) : Blue;
                double time = _clock.Elapsed.TotalSeconds;
                if (_busy)
                {
                    if (_animate)
                    {
                        float width = bar.Width * 0.28f;
                        double eased = Ease(time % 1.2 / 1.2);
                        FillSegment(g, new RectangleF(bar.Left + (float)((-1 + 4.6 * eased) * width), bar.Top, width, bar.Height), low, middle, high, 255, time);
                    }
                    else
                    {
                        FillSegment(g, bar, low, middle, high, 115, time);
                    }
                }
                else
                {
                    float width = (float)(bar.Width * Clamp(_value));
                    if (width >= 1)
                    {
                        DrawGlow(g, bar, width, middle);
                        FillSegment(g, new RectangleF(bar.Left, bar.Top, width, bar.Height), low, middle, high, 255, time);
                    }
                }
            }

            g.Restore(saved);
        }

        // The fill's glow, which shows on the empty part of the bar just past its end.
        private void DrawGlow(Graphics g, Rectangle bar, float width, Color color)
        {
            RectangleF area = new RectangleF(bar.Left + width - bar.Height / 2f, bar.Top, 14 * _scale + bar.Height / 2f, bar.Height);
            using (LinearGradientBrush brush = new LinearGradientBrush(new PointF(area.Left - 1, 0), new PointF(area.Right + 1, 0), Color.FromArgb(90, color), Color.FromArgb(0, color)))
            {
                g.FillRectangle(brush, area);
            }
        }

        private void FillSegment(Graphics g, RectangleF area, Color low, Color middle, Color high, int alpha, double time)
        {
            using (GraphicsPath path = area.Width < area.Height ? Ellipse(area) : Pill(area))
            {
                using (LinearGradientBrush brush = new LinearGradientBrush(new PointF(area.Left - 1, 0), new PointF(area.Right + 1, 0), low, high))
                {
                    ColorBlend blend = new ColorBlend(3);
                    blend.Colors = new[] { Color.FromArgb(alpha, low), Color.FromArgb(alpha, middle), Color.FromArgb(alpha, high) };
                    blend.Positions = new[] { 0f, 0.65f, 1f };
                    brush.InterpolationColors = blend;
                    g.FillPath(brush, path);
                }

                if (!_animate || area.Width < 4 * _scale)
                {
                    return;
                }

                // A soft highlight sweeps along the fill.
                double eased = Ease(time % 1.8 / 1.8);
                RectangleF sheen = new RectangleF(area.Left + (float)((-0.4 + 1.5 * eased) * area.Width), area.Top, area.Width * 0.4f, area.Height);
                GraphicsState saved = g.Save();
                g.SetClip(path, CombineMode.Intersect);
                using (LinearGradientBrush brush = new LinearGradientBrush(new PointF(sheen.Left - 1, 0), new PointF(sheen.Right + 1, 0), Color.Transparent, Color.Transparent))
                {
                    ColorBlend blend = new ColorBlend(3);
                    blend.Colors = new[] { Color.FromArgb(0, 255, 255, 255), Color.FromArgb(89, 255, 255, 255), Color.FromArgb(0, 255, 255, 255) };
                    blend.Positions = new[] { 0f, 0.5f, 1f };
                    brush.InterpolationColors = blend;
                    g.FillRectangle(brush, sheen);
                }

                g.Restore(saved);
            }
        }

        private void DrawDetail(Graphics g)
        {
            Rectangle line = new Rectangle(S(Side), S(DetailTop), S(WindowWidth - 2 * Side), S(DetailHeight));
            int leftWidth = 0;
            if (_left.Length > 0)
            {
                leftWidth = Math.Min(line.Width, TextRenderer.MeasureText(g, _left, _detailFont, Size.Empty, MeasureFlags).Width + 1);
                TextRenderer.DrawText(g, _left, _detailFont, new Rectangle(line.Left, line.Top, leftWidth, line.Height), SecondaryText, LineFlags | TextFormatFlags.Left);
            }

            int rightLeft = line.Left + leftWidth + (leftWidth > 0 ? S(16) : 0);
            if (_right.Length > 0 && rightLeft < line.Right)
            {
                TextRenderer.DrawText(g, _right, _detailFont, new Rectangle(rightLeft, line.Top, line.Right - rightLeft, line.Height), SecondaryText, LineFlags | TextFormatFlags.Right | TextFormatFlags.PathEllipsis);
            }
        }

        private void DrawNote(Graphics g)
        {
            if (!string.IsNullOrEmpty(_note))
            {
                TextRenderer.DrawText(g, _note, _noteFont, new Rectangle(S(Side), S(NoteTop), S(WindowWidth - 2 * Side), _noteHeight), DimText, WrapFlags);
            }
        }

        private void DrawMessage(Graphics g)
        {
            TextRenderer.DrawText(g, _message, _messageFont, new Rectangle(S(Side), S(BarTop), S(WindowWidth - 2 * Side), _messageHeight), SecondaryText, WrapFlags);
        }

        private Font MakeFont(string family, float pixels, FontStyle style)
        {
            Font font = new Font(family, pixels * _scale, style, GraphicsUnit.Pixel);
            if (!string.Equals(font.Name, family, StringComparison.OrdinalIgnoreCase))
            {
                // Older Windows versions lack the heavier Segoe UI faces.
                bool heavier = !string.Equals(family, "Segoe UI", StringComparison.Ordinal);
                font.Dispose();
                font = new Font("Segoe UI", pixels * _scale, heavier ? style | FontStyle.Bold : style, GraphicsUnit.Pixel);
            }

            _fonts.Add(font);
            return font;
        }

        private Button MakeButton(string label, bool primary)
        {
            Button button = new Button();
            button.Text = label;
            button.UseMnemonic = false;
            button.FlatStyle = FlatStyle.Flat;
            button.UseVisualStyleBackColor = false;
            button.BackColor = primary ? Blue : ButtonFace;
            button.ForeColor = primary ? Color.White : Color.FromArgb(0xEE, 0xEE, 0xEE);
            button.FlatAppearance.BorderColor = primary ? Blue : ButtonBorder;
            button.FlatAppearance.MouseOverBackColor = primary ? Color.FromArgb(0x5A, 0x98, 0xFF) : Color.FromArgb(0x36, 0x36, 0x36);
            button.FlatAppearance.MouseDownBackColor = primary ? Color.FromArgb(0x35, 0x75, 0xE6) : Color.FromArgb(0x22, 0x22, 0x22);
            button.Cursor = Cursors.Hand;
            button.Visible = false;
            button.Size = new Size(Math.Max(S(84), TextRenderer.MeasureText(label, Font).Width + S(32)), S(ButtonHeight));
            Controls.Add(button);
            return button;
        }

        private int MeasureWrapped(string text, Font font, int width, int maxLines)
        {
            int line = TextRenderer.MeasureText("Ag", font, Size.Empty, MeasureFlags).Height;
            if (string.IsNullOrEmpty(text))
            {
                return line;
            }

            int height = TextRenderer.MeasureText(text, font, new Size(width, int.MaxValue), WrapFlags).Height;
            return Math.Max(line, Math.Min(height, line * maxLines));
        }

        private int S(float value)
        {
            return (int)Math.Round(value * _scale);
        }

        private static Icon LoadWindowIcon(UpdateJob job)
        {
            try
            {
                using (Stream stream = typeof(UpdateWindow).Assembly.GetManifestResourceStream(IconResourceName))
                {
                    if (stream != null)
                    {
                        return new Icon(stream);
                    }
                }
            }
            catch (Exception)
            {
            }

            try
            {
                // Read before setup replaces RyuSAK.exe.
                return Icon.ExtractAssociatedIcon(job.LaunchExe);
            }
            catch (Exception)
            {
                return null;
            }
        }

        private static Image LoadLogo(UpdateJob job)
        {
            try
            {
                using (Stream stream = typeof(UpdateWindow).Assembly.GetManifestResourceStream(IconResourceName))
                {
                    if (stream != null)
                    {
                        using (Icon icon = new Icon(stream, 128, 128))
                        {
                            return icon.ToBitmap();
                        }
                    }
                }
            }
            catch (Exception)
            {
            }

            try
            {
                using (Icon icon = Icon.ExtractAssociatedIcon(job.LaunchExe))
                {
                    return icon == null ? null : icon.ToBitmap();
                }
            }
            catch (Exception)
            {
                return null;
            }
        }

        private static GraphicsPath Pill(RectangleF area)
        {
            GraphicsPath path = new GraphicsPath();
            float diameter = Math.Min(area.Width, area.Height);
            if (diameter <= 0)
            {
                path.AddRectangle(area);
                return path;
            }

            path.AddArc(area.Left, area.Top, diameter, diameter, 90, 180);
            path.AddArc(area.Right - diameter, area.Top, diameter, diameter, 270, 180);
            path.CloseFigure();
            return path;
        }

        private static GraphicsPath Ellipse(RectangleF area)
        {
            GraphicsPath path = new GraphicsPath();
            path.AddEllipse(area);
            return path;
        }

        private static Color Mix(Color from, Color to, float amount)
        {
            return Color.FromArgb(
                (int)Math.Round(from.R + (to.R - from.R) * amount),
                (int)Math.Round(from.G + (to.G - from.G) * amount),
                (int)Math.Round(from.B + (to.B - from.B) * amount));
        }

        private static double Clamp(double value)
        {
            return value < 0 ? 0 : value > 1 ? 1 : value;
        }

        private static double Ease(double phase)
        {
            return phase * phase * (3 - 2 * phase);
        }

        private static string Percent(double value)
        {
            return ((int)Math.Floor(Clamp(value) * 100 + 1e-6)).ToString(CultureInfo.InvariantCulture) + "%";
        }

        private static string Megabytes(long bytes)
        {
            return (bytes / 1048576.0).ToString("N1", CultureInfo.CurrentCulture);
        }

        private static string ShortMegabytes(long bytes)
        {
            double megabytes = bytes / 1048576.0;
            return megabytes.ToString(megabytes >= 100 ? "N0" : "N1", CultureInfo.CurrentCulture);
        }

        private static void OpenPath(string path)
        {
            if (string.IsNullOrEmpty(path) || !(File.Exists(path) || Directory.Exists(path)))
            {
                return;
            }

            try
            {
                ProcessStartInfo info = new ProcessStartInfo(path);
                info.UseShellExecute = true;
                using (Process.Start(info))
                {
                }
            }
            catch (Exception)
            {
            }
        }
    }
}
