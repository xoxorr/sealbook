# SealBook installer for Windows (Windows PowerShell 5.1+ / PowerShell 7+)
#
#   irm https://raw.githubusercontent.com/xoxorr/sealbook/master/install.ps1 | iex
#
# Options. With "irm | iex" use environment variables; with a script block you can pass parameters:
#   $env:SEALBOOK_AGENTS = "claude-code,codex"     # or "all"        (-Agents)
#   $env:SEALBOOK_YES = "1"                         # no questions    (-Yes)
#   $env:SEALBOOK_DRY_RUN = "1"                     # show the plan only (-DryRun)
#   $env:SEALBOOK_UNINSTALL = "1"                   # take SealBook out of the agents again (-Uninstall)
#   $env:SEALBOOK_NO_MCP = "1"                      # do not register the MCP server in Claude Code (-NoMcp)
#   $env:SEALBOOK_NO_PATH = "1"                     # do not add ~\.sealbook\bin to the user PATH (-NoPath)
#   $env:SEALBOOK_REF = "v0.1.0"                   # branch or tag   (-Ref)
#   $env:SEALBOOK_LANG = "ko"                       # message language: ko / en (default: Windows display language)
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/xoxorr/sealbook/master/install.ps1))) -Agents all -Yes
#
# What it does: checks Node.js >= 20 (offers winget if missing), runs `sealbook setup <agents>` from the GitHub
# tarball (no Git needed), which copies SealBook to %USERPROFILE%\.sealbook\runtime and wires the agent hooks
# (every changed file keeps a .bak-sealbook-<time> copy), adds a `sealbook` command (~\.sealbook\bin\sealbook.cmd on
# the user PATH), then registers the MCP server and checks the seal.
# It never uses `exit` (that would close the window under iex) and restores the environment it touches.
#
# Encoding: UTF-8 *without* BOM on purpose. "irm | iex" keeps a BOM as a character and fails on the first line.
# Windows PowerShell 5.1 reads a BOM-less *file* as the ANSI code page (CP949 on Korean Windows), which garbles the
# Korean messages into quote-like characters and breaks parsing, so do not run this file directly there.
# To try a local copy:  Get-Content -Raw -Encoding UTF8 .\install.ps1 | iex      (or: pwsh -File .\install.ps1)

param(
  [string[]]$Agents = $(if ($env:SEALBOOK_AGENTS) { $env:SEALBOOK_AGENTS -split '[,\s]+' | Where-Object { $_ } } else { @('claude-code') }),
  [string]$Ref = $(if ($env:SEALBOOK_REF) { $env:SEALBOOK_REF } else { 'master' }),
  [string]$Repo = $(if ($env:SEALBOOK_REPO) { $env:SEALBOOK_REPO } else { 'xoxorr/sealbook' }),
  [switch]$Yes = ($env:SEALBOOK_YES -match '^(1|true|yes)$'),
  [switch]$DryRun = ($env:SEALBOOK_DRY_RUN -match '^(1|true|yes)$'),
  [switch]$Uninstall = ($env:SEALBOOK_UNINSTALL -match '^(1|true|yes)$'),
  [switch]$NoMcp = ($env:SEALBOOK_NO_MCP -match '^(1|true|yes)$'),
  [switch]$NoPath = ($env:SEALBOOK_NO_PATH -match '^(1|true|yes)$')
)

function Install-SealBook {
  param([string[]]$Agents, [string]$Ref, [string]$Repo, [bool]$Yes, [bool]$DryRun, [bool]$Uninstall, [bool]$NoMcp, [bool]$NoPath)

  $ko = if ($env:SEALBOOK_LANG) { $env:SEALBOOK_LANG -like 'ko*' } else { (Get-UICulture).Name -like 'ko*' }
  function T([string]$k, [string]$e) { if ($ko) { $k } else { $e } }
  function Say([string]$m) { Write-Host $m }
  function Step([string]$m) { Write-Host ''; Write-Host "==> $m" -ForegroundColor Cyan }
  function Warn([string]$m) { Write-Host $m -ForegroundColor Yellow }
  function Fail([string]$m) { Write-Host $m -ForegroundColor Red }
  function Ask([string]$q) {
    if ($Yes) { return $true }
    try { $a = Read-Host "$q [y/N]" } catch { Warn (T '질문할 수 없는 환경입니다. 묻지 않고 진행하려면 SEALBOOK_YES=1 을 주세요.' 'Cannot prompt here. Set SEALBOOK_YES=1 to proceed without questions.'); return $false }
    return $a -match '^(y|yes|예|네|ㅇ)$'
  }

  if ($env:OS -ne 'Windows_NT') { Fail (T '이 스크립트는 Windows용입니다. macOS·Linux는 README의 npm 설치 명령을 쓰세요.' 'This script is for Windows. On macOS/Linux use the npm install command in the README.'); return }

  $sbHome = Join-Path $env:USERPROFILE '.sealbook'
  $runtimeJs = Join-Path $sbHome 'runtime\bin\sealbook.js'
  # a fresh URL on every run: npx caches by URL and would otherwise reinstall an old copy
  $spec = "https://github.com/$Repo/archive/$Ref.tar.gz?t=$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())"
  $wantsClaude = ($Agents -contains 'claude-code') -or ($Agents -contains 'all')
  $agentArgs = @(if ($Agents -contains 'all') { '--all' } else { $Agents })
  $binDir = Join-Path $sbHome 'bin'
  $launcher = Join-Path $binDir 'sealbook.cmd'
  function Remove-SealBookCommand {
    if (Test-Path -LiteralPath $launcher) { [IO.File]::Delete($launcher) }
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (-not $NoPath -and ($userPath -split ';') -contains $binDir) {
      [Environment]::SetEnvironmentVariable('Path', ((@($userPath -split ';' | Where-Object { $_ -and $_ -ne $binDir })) -join ';'), 'User')
      Say (T "  · sealbook 명령과 사용자 PATH 항목을 뺐습니다: $binDir" "  · Removed the sealbook command and its user PATH entry: $binDir")
    }
  }

  # --- Node.js >= 20 ---------------------------------------------------------------------------------------
  Step (T 'Node.js 확인' 'Checking Node.js')
  function Find-Node {
    $c = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $c) { return $null }
    $v = & $c.Source -p 'process.versions.node' 2>$null
    if (-not $v) { return $null }
    [pscustomobject]@{ Path = $c.Source; Version = [version]$v }
  }
  $node = Find-Node
  if (-not $node -or $node.Version.Major -lt 20) {
    if ($node) { Warn (T "Node.js $($node.Version)는 너무 오래됐습니다(20 이상 필요)." "Node.js $($node.Version) is too old (need 20 or newer).") }
    else { Warn (T 'Node.js가 없습니다(20 이상 필요).' 'Node.js is not installed (need 20 or newer).') }
    $nvm = Get-Command nvm -ErrorAction SilentlyContinue
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($nvm) { Fail (T 'nvm을 쓰고 있습니다. "nvm install lts" 와 "nvm use lts" 를 한 뒤 다시 실행하세요.' 'You use nvm: run "nvm install lts" and "nvm use lts", then run this again.'); return }
    if (-not $winget) { Fail (T 'https://nodejs.org 에서 LTS를 설치한 뒤 새 PowerShell 창에서 다시 실행하세요.' 'Install the LTS from https://nodejs.org, then run this again in a new PowerShell window.'); return }
    $cmd = 'winget install --id OpenJS.NodeJS.LTS -e --source winget'
    if ($DryRun) { Say (T "  (미리보기) 이 명령으로 Node.js LTS를 설치합니다: $cmd" "  (dry run) would install Node.js LTS with: $cmd"); return }
    if (-not (Ask (T "winget으로 Node.js LTS를 설치할까요? ($cmd)" "Install Node.js LTS with winget? ($cmd)"))) { return }
    & winget install --id OpenJS.NodeJS.LTS -e --source winget --accept-package-agreements --accept-source-agreements
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    $node = Find-Node
    if (-not $node -or $node.Version.Major -lt 20) { Fail (T 'Node.js 설치를 확인하지 못했습니다. 새 PowerShell 창에서 다시 실행하세요.' 'Could not find the new Node.js. Run this again in a new PowerShell window.'); return }
  }
  Say "  node $($node.Version)  ($($node.Path))"
  # npx.cmd, not npx: under the default "Restricted" execution policy PowerShell refuses npm's npx.ps1
  $npx = Join-Path (Split-Path $node.Path) 'npx.cmd'
  if (-not (Test-Path $npx)) { $c = Get-Command npx.cmd -ErrorAction SilentlyContinue; if ($c) { $npx = $c.Source } else { Fail (T 'npx.cmd를 찾지 못했습니다. Node.js를 다시 설치하세요.' 'npx.cmd not found. Reinstall Node.js.'); return } }

  $saved = @{}
  foreach ($k in 'npm_config_update_notifier', 'npm_config_fund', 'npm_config_audit', 'npm_config_loglevel') { $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process') }
  $env:npm_config_update_notifier = 'false'; $env:npm_config_fund = 'false'; $env:npm_config_audit = 'false'; $env:npm_config_loglevel = 'error'
  try {
    # --- Uninstall ---------------------------------------------------------------------------------------
    if ($Uninstall) {
      Step (T 'SealBook 연결 해제' 'Removing SealBook from the agents')
      $args0 = @('setup') + $agentArgs + @('--remove') + $(if ($DryRun) { @() } else { @('--apply') })
      if (Test-Path $runtimeJs) { & $node.Path $runtimeJs @args0 } else { & $npx --yes $spec @args0 }
      if ($wantsClaude -and -not $DryRun) {
        $cc = Get-Command claude -ErrorAction SilentlyContinue
        if ($cc) { & $cc.Source mcp remove sealbook -s user 2>$null | Out-Null }
      }
      if (-not $DryRun) { Remove-SealBookCommand }
      Say ''
      Say (T "기록과 키는 지우지 않았습니다(증거 보존): $sbHome" "The log and keys were kept (evidence): $sbHome")
      Say (T '  완전히 지우려면, 보호를 걸었다면 먼저 icacls로 거부 권한을 풀고 그 폴더를 직접 지우세요.' '  To delete them, first undo any protection with icacls, then delete that folder yourself.')
      return
    }

    # --- Plan --------------------------------------------------------------------------------------------
    Step (T "바뀔 내용 미리보기 (GitHub $Repo@$Ref 에서 받는 중, 처음엔 10초 이상 걸릴 수 있음)" "Planned changes (fetching $Repo@$Ref from GitHub, the first run can take 10+ seconds)")
    & $npx --yes $spec setup @agentArgs
    if ($LASTEXITCODE -ne 0) { Fail (T "미리보기 실패 (종료 코드 $LASTEXITCODE)" "Preview failed (exit code $LASTEXITCODE)"); return }
    $mcpArgs = @('mcp', 'add', 'sealbook', '-s', 'user', '--', $node.Path, $runtimeJs, 'serve')
    $mcpLine = 'claude ' + (($mcpArgs | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }) -join ' ')
    $claudeCli = Get-Command claude -ErrorAction SilentlyContinue
    if ($wantsClaude -and -not $NoMcp) {
      if ($claudeCli) { Say (T '  · Claude Code MCP(조회 도구 sealbook_query): 적용할 때 claude mcp add로 등록합니다' '  · Claude Code MCP (query tool sealbook_query): registered with claude mcp add when applying') }
      else { Say (T '  · claude 명령이 PATH에 없어 MCP 자동 등록은 건너뜁니다 (끝에 붙여 넣을 명령을 보여 드립니다)' '  · No claude command on PATH: MCP registration is skipped (a ready-to-paste command is shown at the end)') }
    }
    if ($DryRun) { Say ''; Say (T '미리보기만 했습니다. 아무것도 바꾸지 않았습니다.' 'Dry run: nothing was changed.'); return }
    Say ''
    Say (T '훅은 이 PC의 해당 에이전트 모든 세션에 적용됩니다. 기록 폴더(.sealbook)를 고치는 도구 호출은 차단됩니다.' 'Hooks apply to every session of these agents on this PC. Tool calls that modify the log folder (.sealbook) get blocked.')
    if (-not (Ask (T '적용할까요?' 'Apply?'))) { Say (T '취소했습니다.' 'Cancelled.'); return }

    # --- Apply -------------------------------------------------------------------------------------------
    Step (T '적용' 'Applying')
    & $npx --yes $spec setup @agentArgs --apply
    $code = $LASTEXITCODE
    if ($code -eq -1073740791) { Fail (T 'Node가 강제 종료됐습니다(0xC0000409). 한글 경로 문제를 고치기 전 버전(-Ref)일 수 있습니다. master로 다시 실행하세요.' 'Node aborted (0xC0000409). This -Ref may predate the non-ASCII path fix; run again with master.'); return }
    if ($code -ne 0) { Fail (T "적용 실패 (종료 코드 $code)" "Apply failed (exit code $code)"); return }
    if (-not (Test-Path $runtimeJs)) { Fail (T "실행 파일 사본이 없습니다: $runtimeJs" "Runtime copy is missing: $runtimeJs"); return }

    if ($wantsClaude -and -not $NoMcp -and $claudeCli) {
      & $claudeCli.Source mcp get sealbook *> $null
      if ($LASTEXITCODE -eq 0) { Say (T '  · Claude Code MCP: 이미 등록돼 있음' '  · Claude Code MCP: already registered') }
      else { & $claudeCli.Source @mcpArgs; if ($LASTEXITCODE -ne 0) { Warn (T '  · MCP 등록 실패. 위 명령을 직접 실행하세요.' '  · MCP registration failed; run the command above yourself.') } }
    }

    # --- sealbook command ---------------------------------------------------------------------------------
    # A .cmd launcher (no .ps1 next to it, so the "Restricted" policy cannot block it) in ~\.sealbook\bin,
    # put on the user PATH. It finds the runtime relative to itself, so no non-ASCII path is written into it.
    $nodeForCmd = if ($node.Path -match '^[\x20-\x7E]+$') { "`"$($node.Path)`"" } else { 'node' }
    New-Item -ItemType Directory -Force $binDir | Out-Null
    [IO.File]::WriteAllText($launcher, "@echo off`r`n$nodeForCmd `"%~dp0..\runtime\bin\sealbook.js`" %*`r`n", [Text.Encoding]::ASCII)
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($NoPath) { Say (T "  · sealbook 명령: $launcher (PATH는 건드리지 않음)" "  · sealbook command: $launcher (PATH left alone)") }
    elseif (-not (($userPath -split ';') -contains $binDir)) {
      [Environment]::SetEnvironmentVariable('Path', ((@($userPath -split ';' | Where-Object { $_ }) + $binDir) -join ';'), 'User')
      Say (T "  · sealbook 명령 추가: $binDir (사용자 PATH)" "  · Added the sealbook command: $binDir (user PATH)")
    }
    if (-not (($env:Path -split ';') -contains $binDir)) { $env:Path = "$env:Path;$binDir" }

    # --- Check -------------------------------------------------------------------------------------------
    Step (T '확인' 'Check')
    & $launcher --version
    & $launcher status
    Say ''
    Say (T '끝났습니다. 에이전트(Claude Code 등)를 다시 시작하면 기록이 시작됩니다.' 'Done. Restart your agents (Claude Code etc.) to start recording.')
    Say ((T '  기록 보기:      ' '  View the log:  ') + 'sealbook view')
    Say ((T '  기록 파일 보호: ' '  Protect log:   ') + 'sealbook protect --apply')
    Say ((T '  트레이 앱:      ' '  Tray app:      ') + 'sealbook install-app')
    Say ((T '  되돌리기:       ' '  Undo:          ') + "`$env:SEALBOOK_UNINSTALL=1; irm https://raw.githubusercontent.com/$Repo/$Ref/install.ps1 | iex")
    if ($wantsClaude -and -not $NoMcp -and -not $claudeCli) { Say ((T '  MCP 등록:       ' '  Add MCP:       ') + $mcpLine) }
  }
  finally {
    foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process') }
  }
}

Install-SealBook -Agents $Agents -Ref $Ref -Repo $Repo -Yes:$Yes -DryRun:$DryRun -Uninstall:$Uninstall -NoMcp:$NoMcp -NoPath:$NoPath
