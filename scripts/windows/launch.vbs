' ssh-tunnel-manager Windows desktop launcher.
'
' IMPORTANT: keep this file pure ASCII. Windows Script Host parses .vbs files using
' the system ANSI code page, so UTF-8 text inside a .vbs file can break parsing.
' All localized error messages are written by tunnel.js to logs\last-error.txt as UTF-16LE.
'
' Double click    -> ensure the daemon is running, then open the web dashboard.
' launch.vbs stop -> stop the daemon and release ports.

Option Explicit

Dim sh, fso, winDir, base, cmdFile, logFile, errFile, rc, answer, ts, msg

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
winDir = fso.GetParentFolderName(WScript.ScriptFullName)
base = fso.GetParentFolderName(fso.GetParentFolderName(winDir))
cmdFile = winDir & "\tunnel.cmd"
logFile = base & "\logs\tunnel.log"
errFile = base & "\logs\last-error.txt"

If Not fso.FileExists(base & "\tunnel.js") Then
  MsgBox "tunnel.js was not found. The folder may have been moved or deleted:" & vbCrLf & vbCrLf & base, _
         16, "SSH Tunnel Manager"
  WScript.Quit 3
End If

If WScript.Arguments.Count > 0 Then
  If LCase(WScript.Arguments(0)) = "stop" Then
    rc = sh.Run("cmd /c """ & cmdFile & """ stop", 0, True)
    If rc <> 0 Then
      MsgBox "Failed to stop SSH Tunnel Manager (exit code " & rc & ")." & vbCrLf & vbCrLf & _
             "Log file: " & logFile, 16, "SSH Tunnel Manager"
    End If
    WScript.Quit rc
  End If
End If

rc = sh.Run("cmd /c """ & cmdFile & """ open", 0, True)

If rc <> 0 Then
  msg = "Could not start SSH Tunnel Manager (exit code " & rc & ")."
  If fso.FileExists(errFile) Then
    On Error Resume Next
    Set ts = fso.OpenTextFile(errFile, 1, False, -1)
    If Err.Number = 0 Then
      msg = ts.ReadAll
      ts.Close
    End If
    Err.Clear
    On Error GoTo 0
  End If
  answer = MsgBox(msg & vbCrLf & vbCrLf & "Open the log file for details?", 4 + 48, "SSH Tunnel Manager")
  If answer = 6 Then sh.Run "notepad.exe """ & logFile & """", 1, False
End If

WScript.Quit rc
