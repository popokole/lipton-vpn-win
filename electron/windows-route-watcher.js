const { spawn } = require('node:child_process')
const path = require('node:path')

// Keep the selection independent of the OS query for offline fixture tests.
const routeKey = String.raw`
function Get-RouteKey($rows) {
  # Ignore lease renewal, unrelated host routes, ordering and metric changes
  # that keep the same preferred default and split paths.
  $routes = $rows |
    Where-Object { $_.DestinationPrefix -in '0.0.0.0/0','0.0.0.0/1','128.0.0.0/1' } |
    Sort-Object DestinationPrefix, @{Expression={ [long]$_.RouteMetric + [long]$_.InterfaceMetric }}, InterfaceIndex, NextHop
  $seen = @{}
  return ($routes | ForEach-Object {
    if (!$seen[$_.DestinationPrefix]) {
      $seen[$_.DestinationPrefix] = $true
      '{0}/{1}/{2}' -f $_.DestinationPrefix,$_.InterfaceIndex,$_.NextHop
    }
  }) -join ';'
}
`

// One read-only listener for the connected TUN session. IP Helper also signals
// metric changes with unchanged addresses. Never send gateway/IP data to logs.
const script = String.raw`
$ErrorActionPreference = 'Stop'
${routeKey}
Add-Type -TypeDefinition @'
using System;
using System.Threading;
using System.Runtime.InteropServices;
public static class RouteEvents {
  delegate void Callback(IntPtr context, IntPtr row, int kind);
  static readonly AutoResetEvent pending = new AutoResetEvent(false);
  static readonly Callback signal = delegate { pending.Set(); };
  [DllImport("iphlpapi.dll")]
  static extern uint NotifyRouteChange2(ushort family, Callback callback, IntPtr context, byte initial, out IntPtr handle);
  [DllImport("iphlpapi.dll")]
  static extern uint NotifyIpInterfaceChange(ushort family, Callback callback, IntPtr context, byte initial, out IntPtr handle);
  public static void Start() {
    // EOF on the parent pipe also ends the listener after an Electron crash.
    var reader = new Thread(() => { Console.OpenStandardInput().ReadByte(); Environment.Exit(0); });
    reader.IsBackground = true;
    reader.Start();
    IntPtr handle;
    if (NotifyRouteChange2(2, signal, IntPtr.Zero, 0, out handle) != 0)
      throw new InvalidOperationException();
    NotifyIpInterfaceChange(2, signal, IntPtr.Zero, 0, out handle);
  }
  public static void Wait() {
    pending.WaitOne();
    Thread.Sleep(750);
    pending.Reset();
  }
}
'@
[RouteEvents]::Start()
$previous = $null
while ($true) {
  $current = Get-RouteKey (Get-NetRoute -AddressFamily IPv4 -PolicyStore ActiveStore)
  if ($null -ne $previous -and $current -ne $previous) { [Console]::WriteLine('!') }
  $previous = $current
  [RouteEvents]::Wait()
}
`

function watchWindowsRoutes(onChange, launch = spawn) {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const child = launch(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  let closed = false
  function stop() {
    if (closed) return
    closed = true
    child.stdin.destroy()
    child.stdout.destroy()
    // The parent pipe is already closed. A racing process exit must never
    // interrupt disconnect or the core's guarded recovery.
    if (child.pid && child.exitCode === null) {
      try { child.kill() } catch { /* EOF also stops the reader. */ }
    }
  }
  // Restricted PowerShell or missing cmdlets: leave normal health checks and
  // adapter notifications running. No respawn loop.
  child.on('error', stop)
  child.once('exit', stop)
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  child.stdout.on('data', chunk => {
    if (!closed && chunk.includes('!')) onChange()
  })
  return stop
}

module.exports = { watchWindowsRoutes, _internal: { routeKey } }
