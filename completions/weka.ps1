# <weka-only>
# PowerShell completion for weka, and the function that "weka cd" needs.
#
# To install it, add this line to your profile (the path in $PROFILE):
#
#   weka completion powershell | Out-String | Invoke-Expression
# </weka-only>

Register-ArgumentCompleter -Native -CommandName 'weka', 'weka.cmd', 'weka.ps1' -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)

    # The text of each word up to the cursor. Variables and $(...) aren't expanded.
    $words = @()
    $current = ''
    foreach ($element in ($commandAst.CommandElements | Select-Object -Skip 1)) {
        $extent = $element.Extent
        if ($extent.StartOffset -ge $cursorPosition) { break }
        if ($extent.EndOffset -lt $cursorPosition) {
            $value = $extent.Text
            if ($element -is [System.Management.Automation.Language.StringConstantExpressionAst] -or
                $element -is [System.Management.Automation.Language.ExpandableStringExpressionAst]) {
                $value = $element.Value
            }
            $words += [string]$value
            continue
        }
        $current = $extent.Text.Substring(0, $cursorPosition - $extent.StartOffset)
        # PowerShell takes typographic quotes for plain ones.
        if ($current -match "^['\u2018-\u201b]") {
            $current = $current.Substring(1) -replace "['\u2018-\u201b]$" -replace "(['\u2018-\u201b])['\u2018-\u201b]", '$1'
        } elseif ($current -match '^["\u201c-\u201e]') {
            $current = $current.Substring(1) -replace '["\u201c-\u201e]$' -replace '(["\u201c-\u201e])["\u201c-\u201e]', '$1' -replace '`(.)', '$1'
        } else {
            $current = $current -replace '`(.)', '$1'
        }
    }
    $words += $current

    # In base64, because native commands lose empty arguments and special characters.
    $json = ConvertTo-Json -Compress -InputObject @($words)
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    $exitCode = Get-Variable -Name LASTEXITCODE -Scope Global -ValueOnly -ErrorAction Ignore
    try {
        $output = weka __complete --base64 $encoded 2>$null
        $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("$output"))
    } catch {
        return
    } finally {
        $global:LASTEXITCODE = $exitCode
    }

    # Leaves out the names that can't be passed on safely. PowerShell doesn't
    # quote them for weka.cmd, where cmd.exe would run what follows a "&". Before
    # 7.3, it loses double quotes.
    $unsafe = '[^\s\S]'
    if ($PSVersionTable.PSVersion -lt [version]'7.3') { $unsafe = '"' }
    $name = [string]$commandAst.GetCommandName()
    $command = Get-Command -Name $name -ErrorAction Ignore | Select-Object -First 1
    if ($command -is [System.Management.Automation.AliasInfo]) { $command = $command.ResolvedCommand }
    # weka's own function runs the first of these.
    $isFunction = $command -is [System.Management.Automation.FunctionInfo]
    if ($isFunction) {
        $command = Get-Command -Name $command.Name -CommandType ExternalScript, Application -ErrorAction Ignore | Select-Object -First 1
    }
    if ($command) { $name = $command.Name }
    if ($name -match '\.(cmd|bat)$') { $unsafe = '[&|<>^%"!]' }
    # <weka-only>
    # For 'weka cd', the function passes the name on in base64.
    if ($isFunction -and $words[0] -ceq 'cd') { $unsafe = '[^\s\S]' }
    # </weka-only>

    $found = $false
    foreach ($candidate in $text.Split([char]10)) {
        if ($candidate -eq '' -or $candidate -match $unsafe) { continue }
        $found = $true
        $quoted = $candidate
        if ($candidate -notmatch '^[\p{L}\p{N}_./+=-]+$') {
            $quoted = "'" + [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($candidate) + "'"
        }
        [System.Management.Automation.CompletionResult]::new($quoted, $candidate, 'ParameterValue', $candidate)
    }

    # <weka-only>
    # Returning nothing makes PowerShell complete file names, which wouldn't be
    # worktrees. Offering the typed word keeps it as it is. It can't be empty, and
    # $null is an error before PowerShell 7.7.
    if (-not $found -and $words.Count -gt 1 -and $words[0] -cin 'cd', 'path') {
        $typed = if ($wordToComplete) { $wordToComplete } else { ' ' }
        [System.Management.Automation.CompletionResult]::new($typed, $typed, 'ParameterValue', $typed)
    }
    # </weka-only>
}
