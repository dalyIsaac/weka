# Runs weka from this checkout's source. The setup-local-weka scripts put this
# folder on PATH.
$cli = Join-Path $PSScriptRoot '../../src/cli.mts'
if ($MyInvocation.ExpectingInput) { $input | & node $cli @args } else { & node $cli @args }
exit $LASTEXITCODE
