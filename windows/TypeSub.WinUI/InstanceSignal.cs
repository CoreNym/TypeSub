using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace TypeSub.WinUI;

internal sealed class InstanceSignal : WaitHandle
{
    private const uint ActivateAccess = 0x00100002; // SYNCHRONIZE | EVENT_MODIFY_STATE
    private const int ErrorAlreadyExists = 183;

    private InstanceSignal(SafeWaitHandle handle) => SafeWaitHandle = handle;

    internal static InstanceSignal? Register()
    {
        using var identity = WindowsIdentity.GetCurrent();
        var user = identity.User ?? throw new InvalidOperationException("The Windows user SID is unavailable.");
        var name = $@"Local\TypeSub.WinUI.Activate.{user.Value}";
        // The signal only requests window activation. Allow the same user to set it across UAC.
        var security = $"D:(A;;0x{ActivateAccess:X8};;;{user.Value})S:(ML;;NW;;;ME)";
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor(security, 1, out var descriptor, IntPtr.Zero))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            var attributes = new SecurityAttributes
            {
                Length = Marshal.SizeOf<SecurityAttributes>(),
                SecurityDescriptor = descriptor
            };
            var handle = CreateEventEx(ref attributes, name, 0, ActivateAccess);
            var error = Marshal.GetLastWin32Error();
            if (!handle.IsInvalid && error != ErrorAlreadyExists)
                return new InstanceSignal(handle);

            using (handle)
            {
                if (handle.IsInvalid) throw new Win32Exception(error);
                if (!SetEvent(handle)) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            return null;
        }
        finally { LocalFree(descriptor); }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        internal int Length;
        internal IntPtr SecurityDescriptor;
        internal int InheritHandle;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(
        string security, uint revision, out IntPtr descriptor, IntPtr descriptorSize);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeWaitHandle CreateEventEx(
        ref SecurityAttributes attributes, string name, uint flags, uint access);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetEvent(SafeWaitHandle handle);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr data);
}
