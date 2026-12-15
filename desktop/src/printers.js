'use strict';
/**
 * Talks to the printers this computer already has. Nothing here replaces or
 * changes a printer driver: on Windows, receipts go through the driver's own
 * print queue (winspool, datatype RAW), the same way POS software has always
 * printed ESC/POS to a thermal printer. A USB receipt printer with no Windows driver is
 * reached through Windows' own USB printing port (usbprint), again without touching drivers.
 */
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';

// Sends a file's bytes to a Windows printer queue unchanged (RAW).
const RAW_PRINT_PS1 = String.raw`
param([Parameter(Mandatory=$true)][string]$Printer, [Parameter(Mandatory=$true)][string]$File)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class UltraPosRawPrint {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO { public string pDocName; public string pOutputFile; public string pDataType; }
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool OpenPrinter(string name, out IntPtr handle, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int StartDocPrinter(IntPtr h, int level, [In] DOCINFO di);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool WritePrinter(IntPtr h, byte[] b, int n, out int written);
  public static void Send(string printer, byte[] bytes) {
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw new Exception("Can't open printer (error " + Marshal.GetLastWin32Error() + ")");
    try {
      DOCINFO di = new DOCINFO(); di.pDocName = "Ultra POS receipt"; di.pDataType = "RAW";
      if (StartDocPrinter(h, 1, di) == 0) throw new Exception("The printer refused the job (error " + Marshal.GetLastWin32Error() + ")");
      try {
        StartPagePrinter(h);
        int written;
        if (!WritePrinter(h, bytes, bytes.Length, out written) || written != bytes.Length)
          throw new Exception("Only " + written + " of " + bytes.Length + " bytes reached the printer");
        EndPagePrinter(h);
      } finally { EndDocPrinter(h); }
    } finally { ClosePrinter(h); }
  }
}
"@
[UltraPosRawPrint]::Send($Printer, [System.IO.File]::ReadAllBytes($File))
`;

// USB receipt printers through Windows' own USB printing port (usbprint.sys, interface
// {28d78fad-5a12-11d1-ae5b-0000f803a8c2}). Works when Windows has no driver for the printer
// ("Driver is unavailable") and never installs or replaces one.
//   -Mode list  → one line per printer: devicePath <TAB> instanceId <TAB> name <TAB> VID_xxxx&PID_xxxx
//   -Mode send -Path <devicePath> -File <bytes file>
const USB_DIRECT_PS1 = String.raw`
param([string]$Mode = 'list', [string]$Path = '', [string]$File = '')
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class UltraPosUsb {
  [StructLayout(LayoutKind.Sequential)] struct IfData { public int cbSize; public Guid g; public int flags; public IntPtr r; }
  [StructLayout(LayoutKind.Sequential)] struct DevData { public int cbSize; public Guid g; public int inst; public IntPtr r; }
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr SetupDiGetClassDevs(ref Guid g, IntPtr e, IntPtr h, int flags);
  [DllImport("setupapi.dll", SetLastError = true)] static extern bool SetupDiEnumDeviceInterfaces(IntPtr s, IntPtr d, ref Guid g, int i, ref IfData data);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr s, ref IfData d, IntPtr detail, int size, out int req, ref DevData info);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool SetupDiGetDeviceInstanceId(IntPtr s, ref DevData info, StringBuilder id, int size, out int req);
  [DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr s);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFile(string n, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(SafeFileHandle h, byte[] b, int n, out int written, IntPtr o);
  public static List<string> List() {
    Guid guid = new Guid("28d78fad-5a12-11d1-ae5b-0000f803a8c2");
    List<string> found = new List<string>();
    IntPtr set = SetupDiGetClassDevs(ref guid, IntPtr.Zero, IntPtr.Zero, 0x12);
    if (set == new IntPtr(-1)) return found;
    try {
      for (int i = 0; ; i++) {
        IfData d = new IfData(); d.cbSize = Marshal.SizeOf(d);
        if (!SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref guid, i, ref d)) break;
        DevData info = new DevData(); info.cbSize = Marshal.SizeOf(info);
        int req;
        SetupDiGetDeviceInterfaceDetail(set, ref d, IntPtr.Zero, 0, out req, ref info);
        if (req <= 0) continue;
        IntPtr buf = Marshal.AllocHGlobal(req);
        try {
          Marshal.WriteInt32(buf, IntPtr.Size == 8 ? 8 : 6);
          if (!SetupDiGetDeviceInterfaceDetail(set, ref d, buf, req, out req, ref info)) continue;
          string devicePath = Marshal.PtrToStringUni(new IntPtr(buf.ToInt64() + 4));
          StringBuilder id = new StringBuilder(512);
          SetupDiGetDeviceInstanceId(set, ref info, id, 512, out req);
          found.Add(devicePath + "\t" + id.ToString());
        } finally { Marshal.FreeHGlobal(buf); }
      }
    } finally { SetupDiDestroyDeviceInfoList(set); }
    return found;
  }
  public static void Send(string devicePath, byte[] bytes) {
    // GENERIC_WRITE, share read+write, OPEN_EXISTING
    using (SafeFileHandle h = CreateFile(devicePath, 0x40000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
      if (h.IsInvalid) throw new Exception("Can't open the USB printer (Windows error " + Marshal.GetLastWin32Error() + ")");
      int off = 0;
      while (off < bytes.Length) {
        int n = Math.Min(4096, bytes.Length - off);
        byte[] chunk = new byte[n];
        Array.Copy(bytes, off, chunk, 0, n);
        int written;
        if (!WriteFile(h, chunk, n, out written, IntPtr.Zero)) throw new Exception("The USB printer stopped taking data (Windows error " + Marshal.GetLastWin32Error() + ")");
        if (written <= 0) throw new Exception("The USB printer took no data");
        off += written;
      }
    }
  }
}
"@
if ($Mode -eq 'send') { [UltraPosUsb]::Send($Path, [System.IO.File]::ReadAllBytes($File)); exit 0 }
foreach ($line in [UltraPosUsb]::List()) {
  $parts = $line -split "\t", 2
  $id = $parts[1]; $name = ''; $vidpid = ''
  $ids = @($id)
  try { $parent = (Get-PnpDeviceProperty -InstanceId $id -KeyName 'DEVPKEY_Device_Parent').Data; if ($parent) { $ids += $parent } } catch {}
  foreach ($x in $ids) {
    if (-not $vidpid -and $x -match '(VID_[0-9A-Fa-f]{4}&PID_[0-9A-Fa-f]{4})') { $vidpid = $Matches[1].ToUpper() }
    if (-not $name) { try { $name = [string](Get-PnpDeviceProperty -InstanceId $x -KeyName 'DEVPKEY_Device_BusReportedDeviceDesc').Data } catch {} }
  }
  @($parts[0], $id, $name.Trim(), $vidpid) -join [char]9
}
`;

const LIST_COM_PS1 = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
# One line per COM port: name <TAB> device id <TAB> Bluetooth address <TAB> paired device's name.
# A paired Bluetooth printer gets two ports: the outgoing one carries the printer's address,
# the incoming one carries 000000000000 and never reaches the printer.
$all = @(Get-CimInstance Win32_PnPEntity)
$devices = 'HKLM:\SYSTEM\CurrentControlSet\Services\BTHPORT\Parameters\Devices'
foreach ($p in $all) {
  if ([string]$p.Name -notmatch '\((COM\d+)\)') { continue }
  $id = [string]$p.PNPDeviceID; $bt = ''; $dev = ''
  if ($id -match '^BTHENUM\\' -and $id -match '&([0-9A-Fa-f]{12})_') { $bt = $Matches[1].ToUpper() }
  if ($bt -and $bt -ne '000000000000') {
    $raw = (Get-ItemProperty -Path ("$devices\" + $bt.ToLower()) -Name Name).Name
    if ($raw) { $dev = [Text.Encoding]::UTF8.GetString([byte[]]$raw).Trim([char]0).Trim() }
    if (-not $dev) { $d = $all | Where-Object { [string]$_.PNPDeviceID -like "BTHENUM\DEV_$bt*" } | Select-Object -First 1; if ($d) { $dev = [string]$d.Name } }
  }
  @([string]$p.Name, $id, $bt, $dev) -join [char]9
}
`;

const LIST_PRINTER_PORTS_PS1 = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
# One line per installed printer: name <TAB> port <TAB> the port's network address (if any).
$tcp = @{}
foreach ($t in @(Get-CimInstance Win32_TCPIPPrinterPort)) { $tcp[[string]$t.Name] = [string]$t.HostAddress }
foreach ($p in @(Get-CimInstance Win32_Printer)) {
  $port = [string]$p.PortName
  @([string]$p.Name, $port, [string]$tcp[$port]) -join [char]9
}
`;

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
        reject(new Error(detail || err.message));
      } else {
        resolve(String(stdout));
      }
    });
  });
}

let scriptDir = null;
function scriptPath(name, body) {
  if (!scriptDir) scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultrapos-'));
  const file = path.join(scriptDir, name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, body);
  return file;
}

function powershell(name, body, params, timeoutMs) {
  return run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', scriptPath(name, body), ...params,
  ], timeoutMs);
}

function tempJobFile(bytes) {
  const file = path.join(os.tmpdir(), `ultrapos-job-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
  fs.writeFileSync(file, bytes);
  return file;
}

async function rawPrint(printerName, bytes) {
  const file = tempJobFile(bytes);
  try {
    if (IS_WIN) {
      await powershell('raw-print.ps1', RAW_PRINT_PS1, ['-Printer', printerName, '-File', file], 60_000);
    } else {
      await run('lp', ['-d', printerName, '-o', 'raw', file], 60_000);
    }
  } catch (e) {
    throw new Error(`Couldn't print to "${printerName}": ${e.message}`);
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
}

/**
 * Parses list-com.ps1 lines: "name\tdeviceId\tbtAddress\tdeviceName" (older one-column lines work too).
 * Each port gets kind: 'bluetooth' (sends to a paired device), 'bluetooth-incoming' (only listens,
 * never reaches a printer, so it is left out) or 'serial' (a cable port such as COM1).
 * Bluetooth ports come first.
 */
function parseComPorts(text) {
  const seen = new Set();
  const ports = [];
  for (const line of String(text).split(/\r?\n/)) {
    const [name = '', id = '', bt = '', device = ''] = line.split('\t').map((s) => s.trim());
    const m = /\((COM\d+)\)/i.exec(name);
    if (!m) continue;
    const p = m[1].toUpperCase();
    if (seen.has(p)) continue;
    seen.add(p);
    const bluetooth = /^BTHENUM\\/i.test(id) || /bluetooth/i.test(name);
    let kind = bluetooth ? 'bluetooth' : 'serial';
    if (bluetooth && /^0{12}$/.test(bt)) kind = 'bluetooth-incoming';
    const port = { path: p, name, kind };
    if (device) port.device = device;
    if (kind === 'bluetooth' && /^[0-9A-F]{12}$/i.test(bt)) port.address = bt.toUpperCase();
    ports.push(port);
  }
  const rank = { bluetooth: 0, serial: 1, 'bluetooth-incoming': 2 };
  return ports.filter((x) => x.kind !== 'bluetooth-incoming').sort((a, b) => rank[a.kind] - rank[b.kind]);
}

/**
 * Parses LIST_PRINTER_PORTS_PS1 lines into Map(printer name → {port, host}). host is the network
 * address of a TCP/IP or LPR port (e.g. 169.254.10.10); port is the Windows port (COM4, USB001…).
 */
function parsePrinterPorts(text) {
  const map = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const [name = '', port = '', host = ''] = line.split('\t').map((x) => x.trim());
    if (!name) continue;
    const info = {};
    if (port) info.port = port.replace(/:$/, '');
    if (host) info.host = host;
    map.set(name, info);
  }
  return map;
}

/** Parses `lpstat -v` ("device for NAME: socket://10.0.0.5:9100") the same way, for a Mac. */
function parseLpstat(text) {
  const map = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^device for (.+?):\s*(\S+)/.exec(line.trim());
    if (!m) continue;
    let host = '';
    try {
      const u = new URL(m[2]);
      if (/^(socket|ipp|ipps|lpd|http|https):$/.test(u.protocol)) host = u.hostname;
    } catch {}
    map.set(m[1], host ? { host, port: m[2] } : { port: m[2] });
  }
  return map;
}

let printerPortCache = null;
/** Each installed printer's port. Briefly cached: PowerShell takes a second or two. Never fails. */
async function listPrinterPorts() {
  if (printerPortCache && Date.now() - printerPortCache.at < 60_000) return printerPortCache.map;
  let map = new Map();
  try {
    map = IS_WIN
      ? parsePrinterPorts(await powershell('list-printer-ports.ps1', LIST_PRINTER_PORTS_PS1, [], 20_000))
      : parseLpstat(await run('lpstat', ['-v'], 5_000));
  } catch {}
  printerPortCache = { at: Date.now(), map };
  return map;
}

async function listSerialPorts() {
  if (IS_WIN) return parseComPorts(await powershell('list-com.ps1', LIST_COM_PS1, [], 20_000));
  try {
    return fs.readdirSync('/dev')
      .filter((n) => /^cu\./.test(n) && !/Bluetooth-Incoming-Port|debug-console/i.test(n))
      .map((n) => ({ path: `/dev/${n}`, name: n.slice(3) }));
  } catch {
    return [];
  }
}

/**
 * Parses USB_DIRECT_PS1 list lines into [{key, path, name, vidpid}]. The key is what the POS
 * saves: "usb:VID_0416&PID_5011" (plus "#2" for a second identical printer), so it survives
 * the printer being plugged into another USB socket, which changes the device path.
 */
function parseUsbDirect(text) {
  const out = [];
  const count = {};
  for (const line of String(text).split(/\r?\n/)) {
    const [devicePath = '', , name = '', vidpid = ''] = line.split('\t').map((s) => s.trim());
    if (!/^\\\\\?\\/.test(devicePath)) continue;
    const base = `usb:${vidpid || 'printer'}`;
    count[base] = (count[base] || 0) + 1;
    const key = count[base] > 1 ? `${base}#${count[base]}` : base;
    out.push({ key, path: devicePath, name: name || 'USB receipt printer', vidpid });
  }
  return out;
}

async function listUsbDirect() {
  if (!IS_WIN) return [];
  return parseUsbDirect(await powershell('usb-direct.ps1', USB_DIRECT_PS1, ['-Mode', 'list'], 30_000));
}

let usbCache = [];
async function usbDirectWrite(key, bytes) {
  let hit = usbCache.find((p) => p.key === key);
  if (!hit) {
    usbCache = await listUsbDirect();
    hit = usbCache.find((p) => p.key === key);
  }
  if (!hit) throw new Error('The USB printer isn\'t plugged in. Check the cable and that it is on.');
  const file = tempJobFile(bytes);
  try {
    await powershell('usb-direct.ps1', USB_DIRECT_PS1, ['-Mode', 'send', '-Path', hit.path, '-File', file], 60_000);
  } catch (e) {
    usbCache = []; // re-find it next time (unplugged, or moved to another socket)
    throw new Error(`Couldn't print to the USB printer: ${e.message}`);
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Keeps one COM port open through .NET's SerialPort, the way Windows POS software opens a
// Bluetooth printer's outgoing port (opening it is what makes Windows connect to the printer).
// Connecting takes Windows 1 to 4 seconds, so the port stays open between receipts and only
// closes after a quiet spell (or when Node sends CLOSE / closes stdin).
// stdin:  one line per job, the path of a file holding the receipt's bytes, or OPEN to only
//         connect (the POS asks ahead of a sale or cash moment, so the drawer doesn't wait).
// stdout: one line per job: "OK", or "ERR <Windows' message>" ("ERR REUSED <message>" when the
//         port was already open: the link dropped since the last receipt, so connect again at once).
const SERIAL_SESSION_PS1 = String.raw`
param([Parameter(Mandatory=$true)][string]$Port)
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
$sp = $null
function Close-Port {
  if ($script:sp -ne $null) {
    try { if ($script:sp.IsOpen) { $script:sp.Close() } } catch {}
    try { $script:sp.Dispose() } catch {}
    $script:sp = $null
  }
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null -or $line -eq 'CLOSE') { break }
  $reused = ($sp -ne $null -and $sp.IsOpen)
  $warm = ($line -eq 'OPEN')
  try {
    if (-not $warm) { $bytes = [System.IO.File]::ReadAllBytes($line) }
    if (-not $reused) {
      Close-Port
      $sp = New-Object System.IO.Ports.SerialPort -ArgumentList $Port, 9600
      $sp.Handshake = [System.IO.Ports.Handshake]::None
      $sp.WriteTimeout = 20000
      try { $sp.Open() } catch { throw ("open: " + $_.Exception.GetBaseException().Message) }
    }
    if (-not $warm) {
      $off = 0
      while ($off -lt $bytes.Length) {
        $n = [Math]::Min(512, $bytes.Length - $off)
        $sp.Write($bytes, $off, $n)
        $off += $n
      }
      $sp.BaseStream.Flush()
    }
    [Console]::Out.WriteLine('OK')
  } catch {
    Close-Port
    $msg = ([string]$_.Exception.GetBaseException().Message) -replace '\s+', ' '
    if ($reused) { [Console]::Out.WriteLine('ERR REUSED ' + $msg) } else { [Console]::Out.WriteLine('ERR ' + $msg) }
  }
  [Console]::Out.Flush()
}
# Closing at once can drop the Bluetooth link before the last bytes go out.
if ($sp -ne $null -and $sp.IsOpen) { Start-Sleep -Milliseconds 500 }
Close-Port
`;

// A counter goes minutes between sales; closing after 30 s (1.0.3) made nearly every sale,
// cash out and drawer kick connect again (3 to 10 s). Kept open while the store is busy.
const SERIAL_IDLE_CLOSE_MS = 15 * 60_000;
const sessions = new Map(); // port → {child, waiting, buf, idle, dead}

function openSession(port) {
  const child = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', scriptPath('serial-session.ps1', SERIAL_SESSION_PS1), '-Port', port,
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const s = { port, child, waiting: null, buf: '', idle: null, dead: false };
  const reply = (line) => {
    if (!s.waiting) return;
    const w = s.waiting;
    s.waiting = null;
    w(line);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    s.buf += d;
    let i;
    while ((i = s.buf.indexOf('\n')) >= 0) {
      const line = s.buf.slice(0, i).trim();
      s.buf = s.buf.slice(i + 1);
      if (line) reply(line);
    }
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-500); });
  child.stdin.on('error', () => {});
  child.unref();
  for (const p of [child.stdin, child.stdout, child.stderr]) if (p && p.unref) p.unref();
  const gone = () => {
    s.dead = true;
    clearTimeout(s.idle);
    if (sessions.get(port) === s) sessions.delete(port);
    reply(`ERR the printer helper stopped ${stderr.trim()}`.trim());
  };
  child.on('exit', gone);
  child.on('error', gone);
  sessions.set(port, s);
  return s;
}

function closeSession(s) {
  clearTimeout(s.idle);
  if (sessions.get(s.port) === s) sessions.delete(s.port);
  try { s.child.stdin.end('CLOSE\n'); } catch (_) { /* already gone */ }
}

/** Closes every kept-open printer connection (the app is quitting). */
function closeSerialSessions() {
  for (const s of [...sessions.values()]) closeSession(s);
}

/** One job through the port's open session. Rejects with err.reused = true when a kept-open link had dropped. */
async function sessionSend(port, bytes, timeoutMs = 45_000) {
  return sessionLine(port, tempJobFile(bytes), timeoutMs);
}

/** Connects the port's session now (no bytes sent), so the next print doesn't wait for it. */
async function serialWarm(port) {
  if (!IS_WIN) return;
  await sessionLine(port, null, 30_000);
}

/** `file` null = OPEN (connect only). */
async function sessionLine(port, file, timeoutMs) {
  let s = sessions.get(port);
  if (!s || s.dead) s = openSession(port);
  clearTimeout(s.idle);
  try {
    const line = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        s.waiting = null;
        resolve('ERR The semaphore timeout period has expired (no answer from the printer)');
        s.child.kill();
      }, timeoutMs);
      s.waiting = (l) => { clearTimeout(timer); resolve(l); };
      s.child.stdin.write(`${file || 'OPEN'}\n`);
    });
    if (line === 'OK') return;
    const m = /^ERR(\s+REUSED)?\s*(.*)$/.exec(line);
    const err = new Error(m ? m[2] : line);
    err.reused = !!(m && m[1]);
    throw err;
  } finally {
    if (file) fs.rm(file, { force: true }, () => {});
    if (!s.dead) {
      s.idle = setTimeout(() => closeSession(s), SERIAL_IDLE_CLOSE_MS);
      s.idle.unref(); // an open printer connection never keeps the app (or a test run) alive
    }
  }
}

/**
 * Pure. A COM-port failure in plain words. Windows' own reasons ("The semaphore timeout period
 * has expired", libuv's "UNKNOWN") all mean the printer didn't answer.
 */
function explainSerialError(port, raw) {
  const text = String((raw && raw.message) || raw || '');
  const m = /ULTRAPOS-ERR:\s*(.*)/.exec(text);
  const msg = (m ? m[1] : text).trim();
  if (/semaphore|time(d)?\s?out|ETIMEDOUT|not functioning|element not found|not connected|not ready|UNKNOWN/i.test(msg)) {
    return `The printer on ${port} didn't answer over Bluetooth. Turn it on, keep it near this computer, and make sure no phone or tablet is connected to it.`;
  }
  if (/access.*denied|in use|EBUSY|EACCES|EPERM/i.test(msg)) {
    return `${port} is being used by another program (another Ultra POS window or a printer tool). Close it and try again.`;
  }
  if (/does not exist|cannot find|ENOENT|no such file/i.test(msg)) {
    return `${port} isn't on this computer any more. Pair the printer again in Windows Bluetooth settings.`;
  }
  return `Couldn't reach the printer on ${port}: ${msg}`;
}

async function serialWriteOnce(port, bytes, settleMs) {
  if (IS_WIN) return sessionSend(port, bytes);
  let fh;
  try {
    fh = await fs.promises.open(port, 'r+');
    let off = 0;
    while (off < bytes.length) {
      const { bytesWritten } = await fh.write(bytes, off, bytes.length - off);
      if (!bytesWritten) throw new Error('the port took no data');
      off += bytesWritten;
    }
    await sleep(settleMs);
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * Sends bytes to a COM port (Windows) or a /dev serial device. A Bluetooth printer that was
 * asleep often answers on the second try, so one retry follows a short pause. When a link kept
 * open since the last receipt had dropped, the retry connects again at once.
 */
async function serialWrite(port, bytes, { settleMs = 1500, retryDelayMs = 2000 } = {}) {
  const started = Date.now();
  try {
    await serialWriteOnce(port, bytes, settleMs);
  } catch (first) {
    if (first && first.reused) {
      try {
        return await serialWriteOnce(port, bytes, settleMs);
      } catch (err) {
        throw new Error(explainSerialError(port, err));
      }
    }
    // A slow failure already waited out Windows' Bluetooth timeout; a second one would
    // outlast the POS's 60-second wait.
    if (Date.now() - started > 15_000) throw new Error(explainSerialError(port, first));
    await sleep(retryDelayMs);
    try {
      await serialWriteOnce(port, bytes, settleMs);
    } catch (err) {
      throw new Error(explainSerialError(port, err));
    }
  }
}

/** getPrinters: () => Promise<Electron.PrinterInfo[]> from a webContents. */
function createBackend({ getPrinters, pick }) {
  return {
    async listPrinters() {
      const [list, ports] = await Promise.all([getPrinters(), listPrinterPorts()]);
      return (list || []).map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: !!p.isDefault, ...(ports.get(p.name) || {}) }));
    },
    listSerialPorts,
    listUsbDirect,
    usbDirectWrite,
    rawPrint,
    serialWrite,
    serialWarm,
    pick,
  };
}

module.exports = { createBackend, parseComPorts, parseUsbDirect, parsePrinterPorts, parseLpstat, LIST_PRINTER_PORTS_PS1, serialWrite, serialWarm, SERIAL_IDLE_CLOSE_MS, explainSerialError, closeSerialSessions, RAW_PRINT_PS1, LIST_COM_PS1, USB_DIRECT_PS1, SERIAL_SESSION_PS1 };
