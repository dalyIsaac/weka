# Makes `weka` run this checkout's source, in the current PowerShell session:
#
#   ./scripts/setup-local-weka.ps1

& {
    $ErrorActionPreference = 'Stop'

    & node (Join-Path $PSScriptRoot 'install-dependencies.mts') | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "weka wasn't set up. See the error above." }

    $bin = Join-Path $PSScriptRoot 'local-bin'
    $separator = [IO.Path]::PathSeparator
    if (($env:PATH -split $separator)[0] -ne $bin) { $env:PATH = $bin + $separator + $env:PATH }

    # The function that 'weka setup' adds to profiles, so that
    # 'weka exec -- <command>' works without quotes. It runs the weka on PATH.
    . (Join-Path $PSScriptRoot '../powershell/weka.ps1')
    Set-Item -Path function:global:weka -Value ${function:weka}

    Write-Host "weka now runs from $(Split-Path $PSScriptRoot) in this shell."
}
