# SealBook tray app for Windows (PowerShell 5.1+, built into Windows 10/11).
# Started hidden by launcher.vbs. Shows a wax-seal icon in the notification area:
# green = hash chain verifies, red (+ balloon) = broken. Double-click or "Open viewer" opens the local viewer.
# It only runs the local sealbook CLI (status --json / view); it never touches the log itself.
param(
  [Parameter(Mandatory = $true)][string]$Node,
  [Parameter(Mandatory = $true)][string]$Script,
  [string]$HomeDir = "",
  [switch]$Background
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ko = (Get-Culture).Name -like 'ko*'
function L([string]$k, [string]$e) { if ($ko) { $k } else { $e } }

function ArgLine([string[]]$a) {
  $parts = @('"' + $Script + '"') + $a
  # Parentheses matter: "," binds tighter than "+", so without them this becomes  --home " <dir> "
  if ($HomeDir) { $parts += @('--home', ('"' + $HomeDir + '"')) }
  return ($parts -join ' ')
}

function Invoke-SB([string[]]$a) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Node
  $psi.Arguments = ArgLine $a
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $p = [System.Diagnostics.Process]::Start($psi)
  $out = $p.StandardOutput.ReadToEnd()
  $p.WaitForExit()
  return $out
}

function Open-Viewer {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Node
  $psi.Arguments = ArgLine @('view')
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  [void][System.Diagnostics.Process]::Start($psi)
}

# One tray icon per user: a second launch only opens the viewer.
$mutex = New-Object System.Threading.Mutex($false, 'Local\SealBookTray')
if (-not $mutex.WaitOne(0)) { Open-Viewer; exit }

function New-SealIcon($state) {
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  if ($state -eq $true) { $c = [System.Drawing.Color]::FromArgb(30, 107, 77) }
  elseif ($state -eq $false) { $c = [System.Drawing.Color]::FromArgb(178, 41, 31) }
  else { $c = [System.Drawing.Color]::FromArgb(140, 140, 140) }
  $pts = New-Object 'System.Collections.Generic.List[System.Drawing.PointF]'
  for ($i = 0; $i -lt 96; $i++) {
    $a = $i / 96.0 * 2 * [Math]::PI
    $r = 13.5 + 1.6 * [Math]::Cos(12 * $a)
    $pts.Add((New-Object System.Drawing.PointF ([single](16 + $r * [Math]::Cos($a))), ([single](16 + $r * [Math]::Sin($a)))))
  }
  $g.FillPolygon((New-Object System.Drawing.SolidBrush $c), $pts.ToArray())
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(250, 237, 217)), 3.4
  $pen.StartCap = 'Round'; $pen.EndCap = 'Round'; $pen.LineJoin = 'Round'
  if ($state -eq $true) { $g.DrawLines($pen, [System.Drawing.PointF[]]@((New-Object System.Drawing.PointF 10, 16), (New-Object System.Drawing.PointF 14.5, 20.5), (New-Object System.Drawing.PointF 22.5, 11.5))) }
  elseif ($state -eq $false) { $g.DrawLine($pen, 16, 9, 16, 18); $g.DrawLine($pen, 16, 23, 16, 23.2) }
  else { $g.DrawLine($pen, 11, 16, 21, 16) }
  $g.Dispose()
  return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}
# Start the background recorder for fast hooks (native forwarder) if it is not running yet.
try {
  $dpsi = New-Object System.Diagnostics.ProcessStartInfo
  $dpsi.FileName = $Node
  $dpsi.Arguments = ArgLine @('daemon')
  $dpsi.UseShellExecute = $false
  $dpsi.CreateNoWindow = $true
  [void][System.Diagnostics.Process]::Start($dpsi)
} catch {}

$icons = @{ 'ok' = (New-SealIcon $true); 'bad' = (New-SealIcon $false); 'unknown' = (New-SealIcon $null) }

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $icons['unknown']
$tray.Text = 'SealBook'
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$head = $menu.Items.Add((L '확인 중…' 'Checking…')); $head.Enabled = $false
$last = $menu.Items.Add(''); $last.Enabled = $false; $last.Visible = $false
[void]$menu.Items.Add('-')
$open = $menu.Items.Add((L '화면 열기' 'Open viewer')); $open.add_Click({ Open-Viewer })
$verify = $menu.Items.Add((L '지금 검증' 'Verify now')); $verify.add_Click({ Update-Status })
[void]$menu.Items.Add('-')
$quit = $menu.Items.Add((L 'SealBook 종료' 'Quit SealBook'))
$quit.add_Click({ $tray.Visible = $false; [System.Windows.Forms.Application]::Exit() })
$tray.ContextMenuStrip = $menu
$tray.add_DoubleClick({ Open-Viewer })

$risk = $menu.Items.Add(''); $risk.Visible = $false; $risk.add_Click({ Open-Viewer })
$menu.Items.Remove($risk); $menu.Items.Insert(2, $risk)
$script:lastOK = $null
$script:lastHigh = $null
function Update-Status {
  try { $j = (Invoke-SB @('status', '--json')) | ConvertFrom-Json } catch { $j = $null }
  if ($null -eq $j) {
    $tray.Icon = $icons['unknown']; $head.Text = (L '상태를 읽지 못했습니다' 'Could not read status'); return
  }
  if ($j.ok) {
    $tray.Icon = $icons['ok']
    $head.Text = (L "✅ 봉인 온전함 · 기록 $($j.records)개" "✅ Seal intact · $($j.records) records")
  } else {
    $tray.Icon = $icons['bad']
    $head.Text = (L '❌ 봉인이 깨졌습니다' '❌ Seal broken')
    if ($script:lastOK -eq $true) {
      $msg = if ($j.issues.Count -gt 0) { [string]$j.issues[0] } else { (L '기록이 바뀌었거나 지워졌습니다.' 'Records were changed or removed.') }
      $tray.ShowBalloonTip(10000, (L 'SealBook: 봉인이 깨졌습니다' 'SealBook: seal broken'), $msg, [System.Windows.Forms.ToolTipIcon]::Warning)
    }
  }
  $tip = 'SealBook - ' + $head.Text.Substring(2)
  $tray.Text = $tip.Substring(0, [Math]::Min(63, $tip.Length))
  if ($j.last) { $last.Text = (L '마지막 기록: ' 'Last record: ') + ([DateTime]::Parse($j.last).ToLocalTime().ToString('g')); $last.Visible = $true }
  $script:lastOK = [bool]$j.ok
  $hi = [int]$j.alerts_high; $md = [int]$j.alerts_medium
  if ($hi + $md -gt 0) { $risk.Text = (L "⚠ 위험 행동 $hi건 · 주의 $md건" "⚠ $hi risky · $md caution"); $risk.Visible = $true }
  if ($null -ne $script:lastHigh -and $hi -gt $script:lastHigh -and $j.last_alert) {
    $lab = if ($ko) { $j.last_alert.ko } else { $j.last_alert.en }
    $tray.ShowBalloonTip(10000, (L 'SealBook: 위험 행동 감지' 'SealBook: risky action'), ($lab + ' - ' + $j.last_alert.preview), [System.Windows.Forms.ToolTipIcon]::Warning)
  }
  $script:lastHigh = $hi
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 20000
$timer.add_Tick({ Update-Status })
$timer.Start()
Update-Status
if (-not $Background) { Open-Viewer }
[System.Windows.Forms.Application]::Run()
$tray.Dispose()
$mutex.ReleaseMutex()
