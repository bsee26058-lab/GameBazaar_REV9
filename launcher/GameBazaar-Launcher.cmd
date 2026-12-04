@echo off
setlocal
set "GB_SELF=%~f0"
set "GB_ARG=%~1"
if "%GB_ARG%"=="" set "GB_ARG=@@EMBED@@"
start "" /min powershell -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -Command "$s=[IO.File]::ReadAllText($env:GB_SELF);$i=$s.IndexOf('#'+'PS#');Invoke-Expression ($s.Substring($i+4))"
exit /b
#PS#
# GameBazaar Launcher. Windows PowerShell 5.1 (built into Windows 10/11). ASCII only on purpose.
#
# The website is the interface. This program is what a web page cannot be:
#   open     : opens GameBazaar in its own app window (Edge/Chrome --app mode)
#   helper   : tiny background service on 127.0.0.1:47600 the website talks to (state, install, play, uninstall)
#   worker   : one download job (runs hidden, writes progress to a file, the helper reports it)
#   gamebazaar://connect/<b64 site>[/<id>] and gamebazaar://open/<b64 site>[/<id>] come from the website
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.IO.Compression.FileSystem

$script:Version = 1
$script:Port = 47600
$script:Root = Join-Path $env:LOCALAPPDATA 'GameBazaar'
[void](New-Item -ItemType Directory -Force -Path $script:Root)
$script:JobsDir = Join-Path $script:Root 'jobs'
[void](New-Item -ItemType Directory -Force -Path $script:JobsDir)
$script:LogFile = Join-Path $script:Root 'launcher.log'
$script:InstalledFile = Join-Path $script:Root 'installed.json'
$script:SettingsFile = Join-Path $script:Root 'settings.json'
$script:StopFlag = Join-Path $script:Root 'helper.stop'
$script:Ps1 = Join-Path $script:Root 'launcher.ps1'
$script:Marker = '.gamebazaar-install'

# ---------- helpers ----------
function Write-Log($m) { try { Add-Content -LiteralPath $script:LogFile -Value ((Get-Date -Format 's') + '  [' + $PID + ']  ' + $m) } catch {} }
function Show-Error($m) { [void][System.Windows.Forms.MessageBox]::Show($m, 'GameBazaar Launcher', 'OK', 'Error') }
function Get-SafeName([string]$n) {
  $bad = [IO.Path]::GetInvalidFileNameChars()
  $o = ''
  foreach ($ch in $n.ToCharArray()) { if ($bad -contains $ch) { $o += '_' } else { $o += [string]$ch } }
  $o = $o.Trim().TrimEnd('.')
  if ($o.Length -eq 0) { $o = 'Game' }
  return $o
}
function Read-Json($file) {
  if (-not (Test-Path -LiteralPath $file)) { return $null }
  try { return ([IO.File]::ReadAllText($file, [Text.Encoding]::UTF8) | ConvertFrom-Json) } catch { return $null }
}
function Write-JsonFile($path, $obj) {
  $tmp = $path + '.tmp'
  [IO.File]::WriteAllText($tmp, (ConvertTo-Json -InputObject $obj -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $path -Force
}
function Get-Settings {
  $s = Read-Json $script:SettingsFile
  $o = @{ origins = @(); gamesDir = (Join-Path $script:Root 'Games'); lastOrigin = '' }
  if ($s) {
    if ($s.origins) { $o.origins = @($s.origins) }
    if ($s.gamesDir) { $o.gamesDir = [string]$s.gamesDir }
    if ($s.lastOrigin) { $o.lastOrigin = [string]$s.lastOrigin }
  }
  return $o
}
function Save-Settings($o) { Write-JsonFile $script:SettingsFile $o }
function Get-Installed {
  $x = Read-Json $script:InstalledFile
  if ($null -eq $x) { return @() }
  return @($x)
}
function Save-Installed($list) {
  $arr = @($list)
  if ($arr.Count -eq 0) { [IO.File]::WriteAllText($script:InstalledFile, '[]'); return }
  Write-JsonFile $script:InstalledFile $arr
}
function Find-Installed($gid) {
  foreach ($g in @(Get-Installed)) { if ([string]$g.id -eq $gid) { return $g } }
  return $null
}
function Get-DesktopDir { return [Environment]::GetFolderPath('Desktop') }
function New-Shortcut($lnk, $target, $workDir, $arguments, $icon) {
  $ws = New-Object -ComObject WScript.Shell
  $s = $ws.CreateShortcut($lnk)
  $s.TargetPath = $target
  if ($arguments) { $s.Arguments = $arguments }
  if ($workDir) { $s.WorkingDirectory = $workDir }
  if ($icon) { $s.IconLocation = $icon } else { $s.IconLocation = $target + ',0' }
  $s.Save()
}
function Decode-B64Url([string]$s) {
  $s = $s.Replace('-', '+').Replace('_', '/')
  while (($s.Length % 4) -ne 0) { $s += '=' }
  return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s))
}
function Encode-Path([string]$rel) {
  $parts = @()
  foreach ($p in $rel.Split('/')) { $parts += [Uri]::EscapeDataString($p) }
  return ($parts -join '/')
}
function Get-ErrText($err) {
  $m = $err.Exception.Message
  try { if ($err.ErrorDetails -and $err.ErrorDetails.Message) { $j = $err.ErrorDetails.Message | ConvertFrom-Json; if ($j.error) { $m = [string]$j.error } } } catch {}
  return $m
}
function Test-Pid($p) {
  if (-not $p) { return $false }
  try { $x = Get-Process -Id ([int]$p) -ErrorAction Stop; return ($x.ProcessName -like 'powershell*') } catch { return $false }
}
function Find-Browser {
  $pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
  $c = @()
  if ($pf86) { $c += (Join-Path $pf86 'Microsoft\Edge\Application\msedge.exe') }
  $c += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
  $c += (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe')
  if ($pf86) { $c += (Join-Path $pf86 'Google\Chrome\Application\chrome.exe') }
  $c += (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
  foreach ($p in $c) { if (Test-Path -LiteralPath $p) { return $p } }
  return $null
}

# ---------- local service control ----------
function Test-Helper {
  try {
    $r = [System.Net.HttpWebRequest]::Create('http://127.0.0.1:' + $script:Port + '/ping')
    $r.Proxy = $null; $r.Timeout = 2000
    $resp = $r.GetResponse()
    $ok = ([int]$resp.StatusCode -eq 200)
    $resp.Close()
    return $ok
  } catch { return $false }
}
function Start-HelperProcess {
  $psExe = Join-Path $PSHOME 'powershell.exe'
  Start-Process -FilePath $psExe -ArgumentList ('-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script:Ps1 + '" helper') -WindowStyle Hidden
}
function Ensure-Helper {
  if (Test-Helper) { return }
  Start-HelperProcess
  for ($i = 0; $i -lt 30; $i++) { Start-Sleep -Milliseconds 400; if (Test-Helper) { return } }
  throw 'The launcher service did not start. Details are in launcher.log.'
}
function Stop-OldHelper {
  if (-not (Test-Helper)) { return }
  try { [IO.File]::WriteAllText($script:StopFlag, 'stop') } catch {}
  for ($i = 0; $i -lt 15; $i++) { Start-Sleep -Milliseconds 400; if (-not (Test-Helper)) { break } }
}
function Connect-Origin($origin) {
  if ($origin -notmatch '^https?://[A-Za-z0-9._\-]+(:\d+)?$') { throw 'That website address is not valid.' }
  $s = Get-Settings
  if (@($s.origins) -notcontains $origin) {
    $q = "Allow this website to control the GameBazaar Launcher on this PC?`r`n`r`n" + $origin + "`r`n`r`nIt will be able to install and start games. Only choose Yes if this is your own or your friend's GameBazaar link."
    $r = [System.Windows.Forms.MessageBox]::Show($q, 'GameBazaar Launcher', 'YesNo', 'Question')
    if ($r -ne 'Yes') { return $false }
    $s.origins = @($s.origins) + $origin
  }
  $s.lastOrigin = $origin
  Save-Settings $s
  return $true
}
function Open-App($origin, $gid) {
  $url = $origin + '/'
  if ($gid) { $url += '#game-' + $gid }
  $b = Find-Browser
  if ($b) {
    $profile = Join-Path $script:Root 'app-profile'
    Start-Process -FilePath $b -ArgumentList ('--app=' + $url + ' --user-data-dir="' + $profile + '" --no-first-run --window-size=1320,860')
  } else { Start-Process $url }
}

# ---------- first run: copy ourselves, register gamebazaar:// links, add shortcuts ----------
function Install-Self {
  if (-not $env:GB_SELF) { return }
  $txt = [IO.File]::ReadAllText($env:GB_SELF)
  $i = $txt.IndexOf('#' + 'PS#')
  if ($i -lt 0) { return }
  $code = $txt.Substring($i + 4) -replace '^[\r\n]+', ''
  Stop-OldHelper
  [IO.File]::WriteAllText($script:Ps1, $code, (New-Object System.Text.UTF8Encoding($true)))
  $psExe = Join-Path $PSHOME 'powershell.exe'
  $flags = '-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script:Ps1 + '"'
  $k = 'HKCU:\Software\Classes\gamebazaar'
  [void](New-Item -Path $k -Force)
  Set-ItemProperty -Path $k -Name '(default)' -Value 'URL:GameBazaar Launcher'
  [void](New-ItemProperty -Path $k -Name 'URL Protocol' -Value '' -Force)
  [void](New-Item -Path ($k + '\shell\open\command') -Force)
  Set-ItemProperty -Path ($k + '\shell\open\command') -Name '(default)' -Value ('"' + $psExe + '" ' + $flags + ' "%1"')
  $icon = $null
  $b = Find-Browser
  if ($b) { $icon = $b + ',0' }
  try { New-Shortcut (Join-Path ([Environment]::GetFolderPath('Programs')) 'GameBazaar.lnk') $psExe $script:Root ($flags + ' open') $icon } catch { Write-Log ('start menu shortcut failed: ' + $_.Exception.Message) }
  try { New-Shortcut (Join-Path (Get-DesktopDir) 'GameBazaar.lnk') $psExe $script:Root ($flags + ' open') $icon } catch { Write-Log ('desktop shortcut failed: ' + $_.Exception.Message) }
  Write-Log 'launcher registered'
}

# ======================================================================
# HELPER (the local service the website talks to)
# ======================================================================
function Send-Json($ctx, [int]$code, $obj, $origin) {
  $res = $ctx.Response
  $res.StatusCode = $code
  $res.ContentType = 'application/json; charset=utf-8'
  $res.Headers.Add('Cache-Control', 'no-store')
  if ($origin) {
    $res.Headers.Add('Access-Control-Allow-Origin', $origin)
    $res.Headers.Add('Vary', 'Origin')
    $res.Headers.Add('Access-Control-Allow-Private-Network', 'true')
  }
  $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $obj -Depth 6 -Compress))
  $res.ContentLength64 = $bytes.Length
  $res.OutputStream.Write($bytes, 0, $bytes.Length)
  $res.OutputStream.Close()
}
function Send-Preflight($ctx, $origin, $allowed) {
  $res = $ctx.Response
  if ($allowed) {
    $res.StatusCode = 204
    $res.Headers.Add('Access-Control-Allow-Origin', $origin)
    $res.Headers.Add('Vary', 'Origin')
    $res.Headers.Add('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    $res.Headers.Add('Access-Control-Allow-Headers', 'Content-Type')
    $res.Headers.Add('Access-Control-Allow-Private-Network', 'true')
    $res.Headers.Add('Access-Control-Max-Age', '600')
  } else { $res.StatusCode = 403 }
  $res.Close()
}
function Read-Body($req) {
  $sr = New-Object IO.StreamReader($req.InputStream, [Text.Encoding]::UTF8)
  $t = $sr.ReadToEnd()
  $sr.Close()
  if ($t) { try { return ($t | ConvertFrom-Json) } catch { return $null } }
  return $null
}
function Get-Jobs {
  $out = @()
  foreach ($f in @(Get-ChildItem -LiteralPath $script:JobsDir -Filter '*.json' -File)) {
    if ($f.Name -like '*.spec.json') { continue }
    $j = Read-Json $f.FullName
    if ($null -eq $j) { continue }
    if ($j.state -eq 'done') {
      $r = $j.result
      if ($r) {
        $list = @(Get-Installed | Where-Object { [string]$_.id -ne [string]$j.id })
        $list += [pscustomobject]@{ id = [string]$j.id; title = [string]$r.title; dir = [string]$r.dir; exe = [string]$r.exe; lnk = [string]$r.lnk; when = (Get-Date -Format 's') }
        Save-Installed $list
      }
      Remove-Item -LiteralPath $f.FullName -Force
      continue
    }
    $act = ($j.state -eq 'starting' -or $j.state -eq 'downloading' -or $j.state -eq 'unpacking')
    if ($act -and -not (Test-Pid $j.pid) -and (((Get-Date) - $f.LastWriteTime).TotalSeconds -gt 30)) {
      $j.state = 'error'; $j.error = 'The download process stopped unexpectedly. Press Try again.'
      Write-JsonFile $f.FullName $j
    }
    $out += $j
  }
  return $out
}
function Test-AnyActiveJob {
  foreach ($j in @(Get-Jobs)) { if ($j.state -eq 'starting' -or $j.state -eq 'downloading' -or $j.state -eq 'unpacking') { return $true } }
  return $false
}
function Do-Install($b, $origin) {
  $gid = [string]$b.gameId; $tok = [string]$b.token
  if ($gid -notmatch '^[\w-]+$' -or $tok -notmatch '^[0-9a-f]{48}$') { return @{ code = 400; obj = @{ error = 'Bad install request.' } } }
  if ([string]$b.server -ne $origin) { return @{ code = 403; obj = @{ error = 'The install must come from the allowed website.' } } }
  $jobFile = Join-Path $script:JobsDir ($gid + '.json')
  $old = Read-Json $jobFile
  if ($old -and ($old.state -eq 'starting' -or $old.state -eq 'downloading' -or $old.state -eq 'unpacking') -and (Test-Pid $old.pid)) { return @{ code = 200; obj = @{ ok = $true } } }
  Remove-Item -LiteralPath (Join-Path $script:JobsDir ($gid + '.cancel')) -Force -ErrorAction SilentlyContinue
  $s = Get-Settings
  $specFile = Join-Path $script:JobsDir ($gid + '.spec.json')
  Write-JsonFile $specFile @{ server = $origin; gameId = $gid; token = $tok; gamesDir = [string]$s.gamesDir }
  Write-JsonFile $jobFile @{ id = $gid; title = ''; state = 'starting'; done = 0; total = 0; speed = 0; error = ''; pid = 0; result = $null }
  $psExe = Join-Path $PSHOME 'powershell.exe'
  Start-Process -FilePath $psExe -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script:Ps1 + '" worker "' + $specFile + '"') -WindowStyle Hidden
  return @{ code = 200; obj = @{ ok = $true } }
}
function Do-Cancel($gid) {
  if ($gid -notmatch '^[\w-]+$') { return @{ code = 400; obj = @{ error = 'Bad request.' } } }
  $jobFile = Join-Path $script:JobsDir ($gid + '.json')
  $j = Read-Json $jobFile
  if ($j -and ($j.state -eq 'starting' -or $j.state -eq 'downloading' -or $j.state -eq 'unpacking') -and (Test-Pid $j.pid)) {
    [IO.File]::WriteAllText((Join-Path $script:JobsDir ($gid + '.cancel')), 'x')
  } else {
    Remove-Item -LiteralPath $jobFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $script:JobsDir ($gid + '.spec.json')) -Force -ErrorAction SilentlyContinue
  }
  return @{ code = 200; obj = @{ ok = $true } }
}
function Do-Play($gid) {
  $g = Find-Installed $gid
  if (-not $g) { return @{ code = 404; obj = @{ error = 'That game is not installed.' } } }
  $exe = [string]$g.exe
  if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { return @{ code = 404; obj = @{ error = 'The game file was not found. Install it again.' } } }
  Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)
  return @{ code = 200; obj = @{ ok = $true } }
}
function Do-OpenFolder($gid) {
  $g = Find-Installed $gid
  if (-not $g -or -not (Test-Path -LiteralPath ([string]$g.dir))) { return @{ code = 404; obj = @{ error = 'Folder not found.' } } }
  Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + [string]$g.dir + '"')
  return @{ code = 200; obj = @{ ok = $true } }
}
function Do-Uninstall($gid) {
  $g = Find-Installed $gid
  if (-not $g) { return @{ code = 404; obj = @{ error = 'That game is not installed.' } } }
  $dir = ([string]$g.dir).TrimEnd('\')
  if ($dir.Length -lt 8 -or $dir -notmatch '^[A-Za-z]:\\.+' -or -not (Test-Path -LiteralPath (Join-Path $dir $script:Marker))) {
    return @{ code = 400; obj = @{ error = 'Refusing to delete: this folder was not created by the launcher.' } }
  }
  try {
    if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
    if ($g.lnk -and (Test-Path -LiteralPath ([string]$g.lnk))) { Remove-Item -LiteralPath ([string]$g.lnk) -Force }
  } catch {
    return @{ code = 500; obj = @{ error = ('Could not remove everything (is the game still running?): ' + $_.Exception.Message) } }
  }
  Save-Installed @(Get-Installed | Where-Object { [string]$_.id -ne $gid })
  return @{ code = 200; obj = @{ ok = $true } }
}
function Do-ChooseFolder {
  $owner = New-Object System.Windows.Forms.Form
  $owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.StartPosition = 'CenterScreen'; $owner.Opacity = 0
  $owner.Show()
  $d = New-Object System.Windows.Forms.FolderBrowserDialog
  $d.Description = 'Choose the folder where GameBazaar installs games'
  $s = Get-Settings
  if ($s.gamesDir -and (Test-Path -LiteralPath ([string]$s.gamesDir))) { $d.SelectedPath = [string]$s.gamesDir }
  $r = $d.ShowDialog($owner)
  $owner.Close()
  if ($r -eq 'OK' -and $d.SelectedPath) { $s.gamesDir = $d.SelectedPath; Save-Settings $s }
  return @{ code = 200; obj = @{ ok = $true; gamesDir = [string]$s.gamesDir } }
}
function Handle-Request($ctx) {
  $req = $ctx.Request
  $origin = [string]$req.Headers['Origin']
  $path = $req.Url.AbsolutePath
  $method = $req.HttpMethod
  $s = Get-Settings
  $allowed = ($origin -ne '' -and (@($s.origins) -contains $origin))
  if ($method -eq 'OPTIONS') { Send-Preflight $ctx $origin $allowed; return }
  if ($path -eq '/ping') { Send-Json $ctx 200 @{ ok = $true; version = $script:Version; allowed = $allowed } $origin; return }
  if (-not $allowed) { Send-Json $ctx 403 @{ error = 'This website is not allowed. Use "Allow this website" on the page.'; allowed = $false } $origin; return }
  $body = $null
  if ($method -eq 'POST') { $body = Read-Body $req }
  $r = $null
  if ($path -eq '/state' -and $method -eq 'GET') {
    $jobs = @(Get-Jobs)
    $inst = @(Get-Installed | ForEach-Object { @{ id = [string]$_.id; title = [string]$_.title; dir = [string]$_.dir; exe = [string]$_.exe } })
    $jo = @($jobs | ForEach-Object { @{ id = [string]$_.id; title = [string]$_.title; state = [string]$_.state; done = $_.done; total = $_.total; speed = $_.speed; error = [string]$_.error } })
    $r = @{ code = 200; obj = @{ ok = $true; version = $script:Version; gamesDir = [string]$s.gamesDir; installed = $inst; jobs = $jo } }
  }
  elseif ($method -eq 'POST' -and $body -ne $null) {
    if ($path -eq '/install') { $r = Do-Install $body $origin }
    elseif ($path -eq '/cancel') { $r = Do-Cancel ([string]$body.gameId) }
    elseif ($path -eq '/play') { $r = Do-Play ([string]$body.gameId) }
    elseif ($path -eq '/uninstall') { $r = Do-Uninstall ([string]$body.gameId) }
    elseif ($path -eq '/open-folder') { $r = Do-OpenFolder ([string]$body.gameId) }
    elseif ($path -eq '/choose-folder') { $r = Do-ChooseFolder }
  }
  elseif ($method -eq 'POST' -and $path -eq '/choose-folder') { $r = Do-ChooseFolder }
  if ($null -eq $r) { $r = @{ code = 404; obj = @{ error = 'No such request.' } } }
  Send-Json $ctx $r.code $r.obj $origin
}
function Run-Helper {
  $listener = New-Object System.Net.HttpListener
  $listener.Prefixes.Add('http://127.0.0.1:' + $script:Port + '/')
  try { $listener.Start() } catch { Write-Log ('helper could not start (already running?): ' + $_.Exception.Message); return }
  Write-Log 'helper started'
  $last = Get-Date
  while ($listener.IsListening) {
    $async = $listener.BeginGetContext($null, $null)
    $got = $false
    while (-not $got) {
      $got = $async.AsyncWaitHandle.WaitOne(1000)
      if (-not $got) {
        if (Test-Path -LiteralPath $script:StopFlag) { Remove-Item -LiteralPath $script:StopFlag -Force -ErrorAction SilentlyContinue; Write-Log 'helper stopping (replaced)'; $listener.Stop(); return }
        if (((Get-Date) - $last).TotalMinutes -gt 20 -and -not (Test-AnyActiveJob)) { Write-Log 'helper idle, exiting'; $listener.Stop(); return }
      }
    }
    $ctx = $listener.EndGetContext($async)
    $last = Get-Date
    try { Handle-Request $ctx }
    catch {
      Write-Log ('request failed: ' + $_.Exception.Message)
      try { Send-Json $ctx 500 @{ error = ('Launcher error: ' + $_.Exception.Message) } $null } catch {}
    }
  }
}

# ======================================================================
# WORKER (one install, runs hidden, reports through jobs\<id>.json)
# ======================================================================
function Save-Job([bool]$final) {
  $tries = 1
  if ($final) { $tries = 8 }
  for ($i = 0; $i -lt $tries; $i++) {
    try { Write-JsonFile $script:JobFile $script:Job; return } catch { Start-Sleep -Milliseconds 200 }
  }
}
function Update-Job {
  if ($script:LastWrite.ElapsedMilliseconds -lt 600) { return }
  $script:LastWrite.Restart()
  $el = $script:Clock.Elapsed.TotalSeconds
  $speed = 0
  if ($el -gt 1) { $speed = [long](($script:Done - $script:StartDone) / $el) }
  $script:Job.done = $script:Done
  $script:Job.speed = $speed
  Save-Job $false
}
function Get-OneFile($url, $dest, [long]$expected, $token) {
  $dir = Split-Path -Parent $dest
  if (-not (Test-Path -LiteralPath $dir)) { [void](New-Item -ItemType Directory -Force -Path $dir) }
  $fileBase = $script:Done
  if ((Test-Path -LiteralPath $dest) -and ((Get-Item -LiteralPath $dest).Length -eq $expected)) { $script:Done = $fileBase + $expected; return }
  if ($expected -eq 0) { [IO.File]::WriteAllBytes($dest, (New-Object byte[] 0)); return }
  $part = $dest + '.part'
  $attempt = 0
  while ($true) {
    $attempt++
    $have = [long]0
    if (Test-Path -LiteralPath $part) { $have = (Get-Item -LiteralPath $part).Length }
    if ($have -gt $expected) { Remove-Item -LiteralPath $part -Force; $have = [long]0 }
    if ($have -eq $expected) { break }
    $resp = $null; $fs = $null
    try {
      $req = [System.Net.HttpWebRequest]::Create($url)
      $req.Headers.Add('Authorization', ('Bearer ' + $token))
      $req.Timeout = 30000; $req.ReadWriteTimeout = 60000
      if ($have -gt 0) { $req.AddRange($have) }
      $resp = $req.GetResponse()
      if ($have -gt 0 -and [int]$resp.StatusCode -ne 206) { $have = [long]0 }
      $mode = [IO.FileMode]::Append
      if ($have -eq 0) { $mode = [IO.FileMode]::Create }
      $fs = New-Object System.IO.FileStream($part, $mode, [IO.FileAccess]::Write, [IO.FileShare]::None)
      $in = $resp.GetResponseStream()
      $buf = New-Object byte[] 1048576
      $got = $have
      if (-not $script:Started) { $script:Started = $true; $script:StartDone = $fileBase + $have; $script:Clock.Restart() }
      $tick = [Diagnostics.Stopwatch]::StartNew()
      while ($true) {
        $n = $in.Read($buf, 0, $buf.Length)
        if ($n -le 0) { break }
        $fs.Write($buf, 0, $n)
        $got += $n
        $script:Done = $fileBase + $got
        if ($tick.ElapsedMilliseconds -gt 200) {
          $tick.Restart()
          Update-Job
          if (Test-Path -LiteralPath $script:CancelFile) { throw 'cancelled' }
        }
      }
      if ($got -lt $expected) { throw 'connection closed early' }
    } catch {
      if ((Test-Path -LiteralPath $script:CancelFile) -or $_.Exception.Message -eq 'cancelled') { throw 'cancelled' }
      Write-Log ('download attempt ' + $attempt + ' failed for ' + $dest + ': ' + $_.Exception.Message)
      if ($attempt -ge 6) { throw }
      if ($fs) { $fs.Dispose(); $fs = $null }
      if ($resp) { $resp.Close(); $resp = $null }
      Start-Sleep -Seconds 2
      continue
    } finally {
      if ($fs) { $fs.Dispose() }
      if ($resp) { $resp.Close() }
    }
    break
  }
  Move-Item -LiteralPath $part -Destination $dest -Force
  $script:Done = $fileBase + $expected
  Update-Job
}
function Expand-Zip($zipPath, $destDir) {
  $zip = [IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    $root = [IO.Path]::GetFullPath($destDir).TrimEnd('\') + '\'
    foreach ($e in $zip.Entries) {
      if ($e.FullName.EndsWith('/')) { continue }
      $target = [IO.Path]::GetFullPath((Join-Path $destDir ($e.FullName -replace '/', '\')))
      if (-not $target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { throw 'unsafe path in zip' }
      $td = Split-Path -Parent $target
      if (-not (Test-Path -LiteralPath $td)) { [void](New-Item -ItemType Directory -Force -Path $td) }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $target, $true)
      if (Test-Path -LiteralPath $script:CancelFile) { throw 'cancelled' }
    }
  } finally { $zip.Dispose() }
}
function Run-Worker($specFile) {
  $spec = Read-Json $specFile
  if ($null -eq $spec) { Write-Log 'worker: spec missing'; return }
  try { Remove-Item -LiteralPath $specFile -Force } catch {}
  $gid = [string]$spec.gameId
  $script:JobFile = Join-Path $script:JobsDir ($gid + '.json')
  $script:CancelFile = Join-Path $script:JobsDir ($gid + '.cancel')
  $script:Job = @{ id = $gid; title = ''; state = 'starting'; done = 0; total = 0; speed = 0; error = ''; pid = $PID; result = $null }
  $script:LastWrite = [Diagnostics.Stopwatch]::StartNew()
  $script:Clock = [Diagnostics.Stopwatch]::StartNew()
  $script:Done = [long]0; $script:StartDone = [long]0; $script:Started = $false
  Save-Job $true
  try {
    $server = [string]$spec.server; $token = [string]$spec.token
    $raw = (Invoke-WebRequest -UseBasicParsing -Uri ($server + '/api/launcher/manifest/' + $gid) -Headers @{ Authorization = ('Bearer ' + $token) } -TimeoutSec 60).Content
    $m = $raw | ConvertFrom-Json
    if ($null -eq $m -or $null -eq $m.files) { throw 'The server sent something that is not a game manifest (a browser warning page in the way?).' }
    $files = @($m.files | Where-Object { $_ })
    if ($files.Count -eq 0) { throw 'The admin has not uploaded the game files yet.' }
    [long]$total = 0
    foreach ($f in $files) { $total += [long]$f.size }
    $title = [string]$m.title
    $script:Job.title = $title; $script:Job.total = $total; $script:Job.state = 'downloading'
    Save-Job $true
    $dir = Join-Path ([string]$spec.gamesDir) (Get-SafeName $title)
    [void](New-Item -ItemType Directory -Force -Path $dir)
    [long]$onDisk = 0
    foreach ($f0 in $files) {
      $p0 = Join-Path $dir (([string]$f0.path) -replace '/', '\')
      if (Test-Path -LiteralPath $p0) { $onDisk += (Get-Item -LiteralPath $p0).Length }
      elseif (Test-Path -LiteralPath ($p0 + '.part')) { $onDisk += (Get-Item -LiteralPath ($p0 + '.part')).Length }
    }
    try {
      $drive = New-Object System.IO.DriveInfo($dir.Substring(0, 1))
      if ($drive.AvailableFreeSpace -lt ($total - $onDisk + 200MB)) { throw ('Not enough space on drive ' + $dir.Substring(0, 2) + '. This game needs ' + [math]::Round(($total - $onDisk) / 1GB, 1) + ' GB more and ' + [math]::Round($drive.AvailableFreeSpace / 1GB, 1) + ' GB is free. Change the install folder in Library.') }
    } catch { if ($_.Exception.Message -like 'Not enough space*') { throw } }
    [IO.File]::WriteAllText((Join-Path $dir $script:Marker), $gid)
    $isZip = ($files.Count -eq 1 -and ([string]$files[0].path) -match '\.zip$' -and ([string]$files[0].path) -ne [string]$m.launch)
    foreach ($f in $files) {
      $rel = [string]$f.path
      if ($rel -match '(^|[/\\])\.\.([/\\]|$)' -or $rel.StartsWith('/') -or $rel.StartsWith('\') -or $rel.Contains(':')) { throw ('unsafe file path from server: ' + $rel) }
      $dest = Join-Path $dir ($rel -replace '/', '\')
      Get-OneFile ($server + '/api/download/game/' + $gid + '/' + (Encode-Path $rel)) $dest ([long]$f.size) $token
    }
    if ($isZip) {
      $script:Job.state = 'unpacking'; Save-Job $true
      $zp = Join-Path $dir (([string]$files[0].path) -replace '/', '\')
      Expand-Zip $zp $dir
      Remove-Item -LiteralPath $zp -Force
    }
    $launch = ([string]$m.launch) -replace '/', '\'
    $exe = ''
    if ($launch) { $exe = Join-Path $dir $launch }
    $lnk = Join-Path (Get-DesktopDir) ((Get-SafeName $title) + '.lnk')
    if ($exe -and (Test-Path -LiteralPath $exe)) {
      try { New-Shortcut $lnk $exe (Split-Path -Parent $exe) $null $null } catch { Write-Log ('shortcut failed: ' + $_.Exception.Message); $lnk = '' }
    } else { $exe = ''; $lnk = '' }
    $script:Job.done = $total
    $script:Job.state = 'done'
    $script:Job.result = @{ title = $title; dir = $dir; exe = $exe; lnk = $lnk }
    Save-Job $true
    Write-Log ('installed ' + $title + ' to ' + $dir)
  } catch {
    $msg = Get-ErrText $_
    Write-Log ('worker failed: ' + $msg)
    if ($msg -eq 'cancelled' -or (Test-Path -LiteralPath $script:CancelFile)) { $script:Job.state = 'cancelled'; $script:Job.error = '' }
    else { $script:Job.state = 'error'; $script:Job.error = $msg }
    $script:Job.done = $script:Done
    Save-Job $true
  }
  Remove-Item -LiteralPath $script:CancelFile -Force -ErrorAction SilentlyContinue
}

# ======================================================================
# main
# ======================================================================
function Handle-Link($arg) {
  $parts = $arg.Substring(13).Trim('/').Split('/')
  $verb = $parts[0].ToLower()
  if ($parts.Count -lt 2) { throw 'This link is not valid.' }
  $origin = Decode-B64Url $parts[1]
  $gid = ''
  if ($parts.Count -gt 2 -and $parts[2] -match '^[\w-]+$') { $gid = $parts[2] }
  if ($verb -ne 'connect' -and $verb -ne 'open' -and $verb -ne 'install') { throw 'This link is not valid.' }
  if (-not (Connect-Origin $origin)) { return }
  Ensure-Helper
  if ($verb -ne 'connect') { Open-App $origin $gid }
}
try {
  Install-Self
  $arg = ''
  if ($args.Count -gt 0) { $arg = [string]$args[0] } elseif ($env:GB_ARG) { $arg = [string]$env:GB_ARG }
  if ($arg -eq 'helper') { Run-Helper }
  elseif ($arg -eq 'worker') { Run-Worker ([string]$args[1]) }
  elseif ($arg -like 'gamebazaar://*') { Handle-Link $arg }
  else {
    $s = Get-Settings
    if ($s.lastOrigin) { Ensure-Helper; Open-App ([string]$s.lastOrigin) '' }
    else { Show-Error "To get started, open your GameBazaar website, go to a game you own and press the button to get the launcher. That link tells the launcher which website to use." }
  }
} catch {
  Write-Log ('fatal: ' + $_.Exception.Message + ' | ' + $_.ScriptStackTrace)
  Show-Error ("Something went wrong.`r`n`r`n" + $_.Exception.Message + "`r`n`r`nDetails were saved to:`r`n" + $script:LogFile)
}
