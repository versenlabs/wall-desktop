# What Windows runs instead of an app The Wall holds (see apps.js). Windows
# appends the app's own command line, which lands in $args: this asks the
# running Wall to open the stare gate for it. The Wall starts the app itself
# after the stare; nothing here ever starts it.
param([int]$Port = 8737)

$line = $args -join ' '
$exe = if ($line -match '([^\\/"]+\.exe)') { $Matches[1].ToLower() } else { '' }

try {
  $body = @{ exe = $exe } | ConvertTo-Json -Compress
  Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/app-gate" -ContentType 'application/json' -Body $body -TimeoutSec 5 | Out-Null
} catch {
  # The Wall is down (or its port is taken): the app stays shut, and says why.
  Add-Type -AssemblyName System.Windows.Forms
  [System.Windows.Forms.MessageBox]::Show("The Wall holds $exe and isn't answering, so it stays shut. Start The Wall, then try again.", 'The Wall') | Out-Null
}
