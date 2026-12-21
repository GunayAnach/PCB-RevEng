# WorkBenchy folder opener for Windows (per user, no admin rights needed).
# Registers the workbenchy-open: URL scheme so the Donor "Open folder" button opens Explorer.
# Only existing FOLDERS are opened; files and anything else are ignored.
# Run:  powershell -ExecutionPolicy Bypass -File install-windows.ps1
# Remove: Remove-Item -Recurse HKCU:\Software\Classes\workbenchy-open
$dir = Join-Path $env:LOCALAPPDATA 'WorkBenchy'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$script = Join-Path $dir 'open-folder.ps1'
@'
param([string]$url)
$p = $url -replace '^workbenchy-open:(//)?', ''
$p = [System.Uri]::UnescapeDataString($p).Trim().TrimEnd('/')
if ($p -and (Test-Path -LiteralPath $p -PathType Container)) {
  Start-Process -FilePath explorer.exe -ArgumentList ('"' + $p + '"')
} else {
  Add-Type -AssemblyName PresentationFramework
  [System.Windows.MessageBox]::Show("Folder not found:`n$p`n`nSet the Windows Schematics path in WorkBenchy (Donor panel, gear button).", 'WorkBenchy') | Out-Null
}
'@ | Set-Content -Encoding UTF8 -Path $script
$key = 'HKCU:\Software\Classes\workbenchy-open'
New-Item -Force -Path "$key\shell\open\command" | Out-Null
Set-ItemProperty -Path $key -Name '(default)' -Value 'URL:WorkBenchy open folder'
Set-ItemProperty -Path $key -Name 'URL Protocol' -Value ''
$cmd = 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $script + '" "%1"'
Set-ItemProperty -Path "$key\shell\open\command" -Name '(default)' -Value $cmd
Write-Host "Installed: workbenchy-open: -> $script"
