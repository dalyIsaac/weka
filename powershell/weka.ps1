# The weka function for PowerShell. 'weka setup' and 'weka completion powershell'
# both install it.
#
# It changes to the folder for 'weka cd', which a program can't do.
#
# PowerShell removes the first unquoted -- from what it passes to a function or
# a script, and npm's launcher for weka is a script. This function puts it back,
# so that 'weka exec -- <command>' works without quotes.

function weka {
    $weka = Get-Command -Name weka -CommandType ExternalScript, Application -ErrorAction Ignore | Select-Object -First 1
    if ($null -eq $weka) {
        Write-Error "weka isn't installed, or isn't on your PATH."
        return
    }

    if ($args.Count -gt 0 -and $args[0] -ceq 'cd' -and $args -cnotcontains '-h' -and $args -cnotcontains '--help') {
        # In base64, because weka.cmd would run what follows a "&", and Windows
        # PowerShell decodes output with a legacy code page.
        $words = [string[]]@($args | Select-Object -Skip 1)
        $json = ConvertTo-Json -Compress -InputObject $words
        $output = & $weka __cd --base64 ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
        if ($LASTEXITCODE -ne 0) { return }
        $folder = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("$output"))
        Set-Location -LiteralPath $folder.TrimEnd([char]10)
        return
    }

    $list = @($args)
    try {
        # The command as it was typed. Only used to find the --, never run.
        $position = [System.Management.Automation.InvocationInfo].GetProperty('ScriptPosition', [System.Reflection.BindingFlags]'Instance, NonPublic').GetValue($MyInvocation)
        $name = $MyInvocation.InvocationName
        $ast = [System.Management.Automation.Language.Parser]::ParseInput($position.Text, [ref]$null, [ref]$null)
        $typed = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq $name }, $true)
        $words = @($typed.CommandElements | Select-Object -Skip 1)
        # How many arguments come before and after the --. An expanded array
        # (@name) can be any number, and PowerShell splits -name:value in two.
        $counts = @(0, 0)
        $arrays = @($false, $false)
        $side = 0
        foreach ($word in $words) {
            if ($side -eq 0 -and $word.Extent.Text -eq '--') { $side = 1; continue }
            if ($word -is [System.Management.Automation.Language.VariableExpressionAst] -and $word.Splatted) {
                $arrays[$side] = $true
            } elseif ($word -is [System.Management.Automation.Language.CommandParameterAst] -and $null -ne $word.Argument) {
                $counts[$side] += 2
            } else {
                $counts[$side] += 1
            }
        }
        $at = -1
        if ($side -eq 1) {
            if (-not $arrays[0]) { $at = $counts[0] }
            elseif (-not $arrays[1]) { $at = $list.Count - $counts[1] }
        }
        if ($at -ge 0 -and $at -le $list.Count) {
            $list = @($list | Select-Object -First $at) + '--' + @($list | Select-Object -Skip $at)
        }
    } catch {
        # Without the typed command, weka gets what PowerShell passed on.
        $list = @($args)
    }

    if ($MyInvocation.ExpectingInput) { $input | & $weka @list } else { & $weka @list }
}
