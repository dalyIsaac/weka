# PowerShell completion for weka.
#
# To install it, add this line to your profile (the path in $PROFILE):
#
#   weka completion powershell | Out-String | Invoke-Expression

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
        if ($current -match "^'") {
            $current = $current.Substring(1) -replace "'$" -replace "''", "'"
        } elseif ($current -match '^"') {
            $current = $current.Substring(1) -replace '"$' -replace '""', '"' -replace '`(.)', '$1'
        } else {
            $current = $current -replace '`(.)', '$1'
        }
    }
    $words += $current

    # In base64, because native commands lose empty arguments and special characters.
    $json = ConvertTo-Json -Compress -InputObject @($words)
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    $exitCode = $global:LASTEXITCODE
    try {
        $output = weka __complete --base64 $encoded 2>$null
        $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("$output"))
    } catch {
        return
    } finally {
        $global:LASTEXITCODE = $exitCode
    }

    # Returning nothing makes PowerShell complete file names.
    foreach ($candidate in $text.Split([char]10)) {
        if ($candidate -eq '') { continue }
        $quoted = $candidate
        if ($candidate -notmatch '^[\p{L}\p{N}_./+=-]+$') {
            $quoted = "'" + [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($candidate) + "'"
        }
        [System.Management.Automation.CompletionResult]::new($quoted, $candidate, 'ParameterValue', $candidate)
    }
}
