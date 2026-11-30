' Runs a command with NO console window at all -- not even the brief flash that
' `powershell -WindowStyle Hidden` makes (the console exists before PowerShell
' can hide it). wscript.exe is a GUI-subsystem program, so it owns no console,
' and Run(..., 0, True) creates the child already hidden and waits for it, so a
' scheduled task still sees the real exit code and its no-overlap rule holds.
' Usage: wscript.exe //B //Nologo run-hidden.vbs <program> [args...]
' Added 2026-09-28 for the Laya task (every 2 min = ~720 flashes a day).
' `conhost.exe --headless` was tried first and left powershell.exe hung.
'
' 2026-10-15: in the repository, and used by install-service.ps1 (Senka) and
' install-laya-task.ps1 (Laya). With Windows Terminal as the default terminal
' (Windows 11), `powershell -WindowStyle Hidden` does not even flash -- the
' console is handed to Windows Terminal and its window STAYS open for as long
' as the program runs. Measured: started like the task starts it, a Windows
' Terminal window appeared; started through this file, none did.
' Caveat: Stop-ScheduledTask ends wscript.exe only, not the program it started
' (measured) -- run-daemon.ps1 therefore stops an earlier launcher itself.
Dim args, cmd, i
Set args = WScript.Arguments
If args.Count = 0 Then WScript.Quit 2
cmd = ""
For i = 0 To args.Count - 1
  If InStr(args(i), " ") > 0 Then
    cmd = cmd & """" & args(i) & """ "
  Else
    cmd = cmd & args(i) & " "
  End If
Next
WScript.Quit CreateObject("WScript.Shell").Run(Trim(cmd), 0, True)
