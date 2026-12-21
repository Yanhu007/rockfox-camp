Option Explicit
Dim files, shell, folder, script, powershell, command
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
folder = files.GetParentFolderName(WScript.ScriptFullName)
If WScript.Arguments.Count = 1 Then
    If WScript.Arguments(0) = "--managed" Then
        If Not files.FileExists(files.BuildPath(folder, "camp-runtime.json")) Then WScript.Quit 1
        command = """" & files.BuildPath(folder, "node.exe") & """ """ & files.BuildPath(folder, "packages\bootstrap\launcher.mjs") & """"
        WScript.Quit shell.Run(command, 0, True)
    End If
End If
script = files.BuildPath(folder, "start-gateway.ps1")
powershell = shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
command = """" & powershell & """ -NoProfile -NonInteractive -WindowStyle Hidden -File """ & script & """ -Supervise"
If WScript.Arguments.Count = 1 Then
    command = command & " -NodePath """ & WScript.Arguments(0) & """"
End If
' Hide the console at creation, but keep the task tied to the supervisor's lifetime.
WScript.Quit shell.Run(command, 0, True)
