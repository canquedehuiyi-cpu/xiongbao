using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

// Opens a program with the rights a double click gives it. A cloud machine runs everything as administrator,
// which no one's desktop does, and since version 150 WebView2 leaves out the account's own settings
// (WEBVIEW2_*, HKCU) for a program with those rights: what a trial does with them could not be seen there.
public static class Ordinary
{
    const string Medium = "S-1-16-8192";

    // Suspended until the caller has hold of it, so that one that ends at once is not missed.
    public static Process Open(string file, IDictionary more)
    {
        IntPtr own = IntPtr.Zero, token = IntPtr.Zero, environment = IntPtr.Zero;
        var made = new PROCESS_INFORMATION();
        try
        {
            // ASSIGN_PRIMARY | DUPLICATE | QUERY | ADJUST_DEFAULT
            Check(OpenProcessToken(GetCurrentProcess(), 0x1 | 0x2 | 0x8 | 0x80, out own));
            // LUA_TOKEN: the administrators' groups only deny, their privileges are gone.
            Check(CreateRestrictedToken(own, 0x4, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out token));
            using (var identity = WindowsIdentity.GetCurrent())
            {
                // What it makes belongs to the person, and not to a group it is no longer in.
                SetSid(token, 4, identity.User, false);
                SetDefaultAcl(token, identity.User);
            }
            SetSid(token, 25, new SecurityIdentifier(Medium), true);

            environment = Marshal.StringToHGlobalUni(Block(more));
            var start = new STARTUPINFO();
            start.cb = Marshal.SizeOf<STARTUPINFO>();
            // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT
            Check(CreateProcessAsUserW(token, file, new StringBuilder("\"" + file + "\""), IntPtr.Zero, IntPtr.Zero, false, 0x4 | 0x400, environment, Path.GetDirectoryName(file), ref start, out made));
            var process = Process.GetProcessById(made.dwProcessId);
            var held = process.Handle;
            if (ResumeThread(made.hThread) == uint.MaxValue) throw new Win32Exception();
            return process;
        }
        finally
        {
            if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
            foreach (var handle in new[] { made.hThread, made.hProcess, token, own }) if (handle != IntPtr.Zero) CloseHandle(handle);
        }
    }

    // Whether a running program has them: neither raised nor above the level of an ordinary program.
    public static bool Has(int id)
    {
        IntPtr process = IntPtr.Zero, token = IntPtr.Zero;
        try
        {
            process = OpenProcess(0x1000, false, id);
            Check(process != IntPtr.Zero);
            Check(OpenProcessToken(process, 0x8, out token));
            return Read(token, 20, at => Marshal.ReadInt32(at)) == 0
                && Read(token, 25, at => new SecurityIdentifier(Marshal.ReadIntPtr(at)).Value) == Medium;
        }
        finally
        {
            foreach (var handle in new[] { token, process }) if (handle != IntPtr.Zero) CloseHandle(handle);
        }
    }

    static void Check(bool done)
    {
        if (!done) throw new Win32Exception();
    }

    static string Block(IDictionary more)
    {
        var all = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables()) all[(string)entry.Key] = (string)entry.Value;
        foreach (DictionaryEntry entry in more) all[entry.Key.ToString()] = entry.Value.ToString();
        var block = new StringBuilder();
        foreach (var entry in all) block.Append(entry.Key).Append('=').Append(entry.Value).Append('\0');
        return block.Append('\0').ToString();
    }

    // A TOKEN_OWNER, or a TOKEN_MANDATORY_LABEL, which has the attributes behind the pointer; then the SID.
    static void SetSid(IntPtr token, int kind, SecurityIdentifier sid, bool label)
    {
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        var head = label ? 2 * IntPtr.Size : IntPtr.Size;
        var at = Marshal.AllocHGlobal(head + bytes.Length);
        try
        {
            Marshal.WriteIntPtr(at, at + head);
            if (label) Marshal.WriteInt32(at, IntPtr.Size, 0x20); // SE_GROUP_INTEGRITY
            Marshal.Copy(bytes, 0, at + head, bytes.Length);
            Check(SetTokenInformation(token, kind, at, head + bytes.Length));
        }
        finally { Marshal.FreeHGlobal(at); }
    }

    static void SetDefaultAcl(IntPtr token, SecurityIdentifier person)
    {
        var acl = new RawAcl(GenericAcl.AclRevision, 2);
        foreach (var sid in new[] { person, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) })
            acl.InsertAce(acl.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, 0x10000000, sid, false, null)); // GENERIC_ALL
        var bytes = new byte[acl.BinaryLength];
        acl.GetBinaryForm(bytes, 0);
        var at = Marshal.AllocHGlobal(IntPtr.Size + bytes.Length);
        try
        {
            Marshal.WriteIntPtr(at, at + IntPtr.Size);
            Marshal.Copy(bytes, 0, at + IntPtr.Size, bytes.Length);
            Check(SetTokenInformation(token, 6, at, IntPtr.Size + bytes.Length));
        }
        finally { Marshal.FreeHGlobal(at); }
    }

    static T Read<T>(IntPtr token, int kind, Func<IntPtr, T> value)
    {
        GetTokenInformation(token, kind, IntPtr.Zero, 0, out var size);
        var at = Marshal.AllocHGlobal(size);
        try
        {
            Check(GetTokenInformation(token, kind, at, size, out size));
            return value(at);
        }
        finally { Marshal.FreeHGlobal(at); }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int id);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disabled, IntPtr disable, uint deleted, IntPtr delete, uint restricted, IntPtr restrict, out IntPtr made);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, IntPtr value, int length);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr value, int length, out int size);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessAsUserW(IntPtr token, string file, StringBuilder command, IntPtr process, IntPtr thread, bool inherit, uint flags, IntPtr environment, string folder, ref STARTUPINFO start, out PROCESS_INFORMATION made);
}
