# Process sampler for run.mjs on Windows. Every 250 ms prints one JSON line:
#   {"p":[[pid, parentPid, "name", privateWorkingSetKb, cpu100ns, createdMs], ...], "w":[pid, ...]}
# "w" lists msedgewebview2.exe processes whose command line names the shell's user data folder.
param([string]$Marker)
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class Procs {
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, IntPtr buffer, int length, out int needed);
  static IntPtr buffer = IntPtr.Zero; static int size = 1 << 20;
  public static List<long> WebViews = new List<long>();
  // SystemProcessInformation: one call gives parent, private working set and CPU time for every process.
  public static string Snapshot() {
    for (;;) {
      if (buffer == IntPtr.Zero) buffer = Marshal.AllocHGlobal(size);
      int needed; int status = NtQuerySystemInformation(5, buffer, size, out needed);
      if (status == 0) break;
      if (status != unchecked((int)0xC0000004)) throw new Exception("NtQuerySystemInformation failed: " + status);
      Marshal.FreeHGlobal(buffer); buffer = IntPtr.Zero; size = Math.Max(size * 2, needed + 65536);
    }
    WebViews.Clear();
    var json = new StringBuilder("[");
    for (long offset = 0; ;) {
      IntPtr entry = new IntPtr(buffer.ToInt64() + offset);
      int next = Marshal.ReadInt32(entry, 0);
      long privateKb = Marshal.ReadInt64(entry, 8) / 1024, createdMs = Marshal.ReadInt64(entry, 32) / 10000;
      long cpu = Marshal.ReadInt64(entry, 40) + Marshal.ReadInt64(entry, 48);
      IntPtr nameAt = Marshal.ReadIntPtr(entry, 64);
      string name = nameAt == IntPtr.Zero ? "" : Marshal.PtrToStringUni(nameAt, (ushort)Marshal.ReadInt16(entry, 56) / 2);
      long pid = Marshal.ReadIntPtr(entry, 80).ToInt64(), parent = Marshal.ReadIntPtr(entry, 88).ToInt64();
      if (name == "msedgewebview2.exe") WebViews.Add(pid);
      if (json.Length > 1) json.Append(',');
      json.Append('[').Append(pid).Append(',').Append(parent).Append(",\"").Append(name.Replace("\\", "").Replace("\"", ""))
        .Append("\",").Append(privateKb).Append(',').Append(cpu).Append(',').Append(createdMs).Append(']');
      if (next == 0) break;
      offset += next;
    }
    return json.Append(']').ToString();
  }
}
'@
$ours = @{}
for (;;) {
  $processes = [Procs]::Snapshot()
  $webViews = @([Procs]::WebViews)
  if ($webViews | Where-Object { -not $ours.ContainsKey($_) }) {
    foreach ($process in Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -Property ProcessId, CommandLine) {
      $ours[[long]$process.ProcessId] = [bool]($process.CommandLine -and $process.CommandLine.Contains($Marker))
    }
    foreach ($id in $webViews) { if (-not $ours.ContainsKey($id)) { $ours[$id] = $false } }
  }
  $mine = @($webViews | Where-Object { $ours[$_] }) -join ','
  [Console]::Out.WriteLine("{`"p`":$processes,`"w`":[$mine]}")
  Start-Sleep -Milliseconds 250
}
