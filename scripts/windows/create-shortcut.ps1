$ErrorActionPreference = "Stop"

$WinDir = $PSScriptRoot
$RepoRoot = Split-Path (Split-Path $WinDir -Parent) -Parent
$VbsPath = Join-Path $WinDir "launch.vbs"
$IconPath = Join-Path $RepoRoot "assets\app-icon.ico"
$Desktop = [Environment]::GetFolderPath("Desktop")
$ShortcutPath = Join-Path $Desktop "SSH Tunnel Manager.lnk"

$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = "$env:SystemRoot\System32\wscript.exe"
$Shortcut.Arguments = "`"$VbsPath`""
$Shortcut.WorkingDirectory = $RepoRoot
if (Test-Path $IconPath) {
  $Shortcut.IconLocation = "$IconPath,0"
}
$Shortcut.Description = "Start SSH Tunnel Manager and open the web dashboard"
$Shortcut.Save()

Write-Host "Created desktop shortcut: $ShortcutPath"
