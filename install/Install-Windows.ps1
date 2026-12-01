# NAS_BOT installer for Windows 10/11.
# Safe to re-run: it updates the app and never touches your data in %USERPROFILE%\NAS_BOT.
# Read SECURITY.md first. Hobby use only.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$repo        = 'B3Mac/NAS_BOT'
$electronVer = '45.5.0'
$installDir  = Join-Path $env:LOCALAPPDATA 'NAS_BOT'
$exe         = Join-Path $installDir 'NAS_BOT.exe'
$appId       = 'NAS_BOT'

# 1. Find the source: the repo this script lives in, or download it (for irm | iex installs)
$src = $null
if ($PSScriptRoot) { $src = Split-Path -Parent $PSScriptRoot }
if (-not $src -or -not (Test-Path (Join-Path $src 'app\main.js'))) {
  Write-Host "Downloading NAS_BOT from github.com/$repo ..." -ForegroundColor Cyan
  $tmp = Join-Path $env:TEMP 'nasbot-src'
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force $tmp | Out-Null
  Invoke-WebRequest "https://github.com/$repo/archive/refs/heads/main.zip" -OutFile "$tmp\src.zip" -UseBasicParsing
  Expand-Archive "$tmp\src.zip" $tmp -Force
  $src = (Get-ChildItem $tmp -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'app\main.js') } | Select-Object -First 1).FullName
  if (-not $src) { throw "Couldn't unpack the NAS_BOT source." }
}

# 2. Close a running copy
Get-Process -Name 'NAS_BOT' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 500

# 3. Electron runtime (one-time download, ~110 MB), renamed to NAS_BOT.exe
$verFile = Join-Path $installDir 'electron-version.txt'
$haveVer = if (Test-Path $verFile) { (Get-Content $verFile -Raw).Trim() } else { '' }
if (-not (Test-Path $exe) -or $haveVer -ne $electronVer) {
  $url = "https://github.com/electron/electron/releases/download/v$electronVer/electron-v$electronVer-win32-x64.zip"
  $zip = Join-Path $env:TEMP "electron-v$electronVer-win32-x64.zip"
  Write-Host "Downloading Electron $electronVer (one time)..." -ForegroundColor Cyan
  if (Get-Command curl.exe -ErrorAction SilentlyContinue) { curl.exe -L --fail -o $zip $url } else { Invoke-WebRequest $url -OutFile $zip -UseBasicParsing }
  if (-not (Test-Path $zip)) { throw "Download failed: $url" }
  Remove-Item $installDir -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force $installDir | Out-Null
  if (Get-Command tar.exe -ErrorAction SilentlyContinue) { tar.exe -xf $zip -C $installDir } else { Expand-Archive $zip $installDir -Force }
  Remove-Item $zip -Force
  Rename-Item (Join-Path $installDir 'electron.exe') 'NAS_BOT.exe'
  Remove-Item (Join-Path $installDir 'resources\default_app.asar') -Force -ErrorAction SilentlyContinue
  Set-Content $verFile $electronVer
}

# 4. App code (always replaced)
$appDir = Join-Path $installDir 'resources\app'
Remove-Item $appDir -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item (Join-Path $src 'app') $appDir -Recurse -Force

# 5. Desktop + Start menu shortcuts, tagged with the app's ID so a taskbar pin groups with the window
try {
  if (-not ('NB.L' -as [type])) {
    Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;using System.Runtime.InteropServices.ComTypes;namespace NB{[StructLayout(LayoutKind.Sequential,Pack=4)]public struct PK{public Guid f;public uint p;}[StructLayout(LayoutKind.Explicit,Size=24)]public struct PV{[FieldOffset(0)]public ushort vt;[FieldOffset(8)]public IntPtr ptr;}[ComImport,InterfaceType(ComInterfaceType.InterfaceIsIUnknown),Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]public interface IPS{void GetCount(out uint c);void GetAt(uint i,out PK k);void GetValue(ref PK k,out PV v);void SetValue(ref PK k,ref PV v);void Commit();}[ComImport,Guid("00021401-0000-0000-C000-000000000046")]public class SL{}public static class L{public static void SetId(string lnk,string id){var o=new SL();var pf=(IPersistFile)o;pf.Load(lnk,2);var ps=(IPS)o;var k=new PK{f=new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"),p=5};var v=new PV{vt=31,ptr=Marshal.StringToCoTaskMemUni(id)};ps.SetValue(ref k,ref v);ps.Commit();pf.Save(lnk,true);Marshal.FreeCoTaskMem(v.ptr);}}}'
  }
} catch { Write-Warning "Couldn't load the taskbar-ID helper; shortcuts still work." }
$shell = New-Object -ComObject WScript.Shell
$links = @(
  (Join-Path ([Environment]::GetFolderPath('Desktop')) 'NAS_BOT.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'NAS_BOT.lnk')
)
$pinned = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\NAS_BOT.lnk'
if (Test-Path $pinned) { $links += $pinned }
foreach ($path in $links) {
  $lnk = $shell.CreateShortcut($path)
  $lnk.TargetPath       = $exe
  $lnk.WorkingDirectory = $installDir
  $lnk.IconLocation     = "$appDir\icon.ico,0"
  $lnk.Description      = 'Chat with your AI agent to manage your NAS'
  $lnk.Save()
  try { [NB.L]::SetId($path, $appId) } catch {}
}
try { Start-Process -FilePath "$env:SystemRoot\System32\ie4uinit.exe" -ArgumentList '-show' -WindowStyle Hidden -Wait } catch {}

# 6. Checks
if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) { Write-Warning "OpenSSH client not found. Settings > Apps > Optional features > OpenSSH Client." }
if (-not (Test-Path (Join-Path $env:USERPROFILE '.local\bin\claude.exe')) -and -not (Get-Command claude -ErrorAction SilentlyContinue)) {
  Write-Host "Note: Claude Code isn't installed. Install it, or pick another agent in NAS_BOT's Settings." -ForegroundColor Yellow
}

Write-Host "Done. NAS_BOT is on your Desktop and in the Start menu. Your data lives in $env:USERPROFILE\NAS_BOT. Opening it now..." -ForegroundColor Green
Start-Process $exe
