Option Explicit
Dim files, shell, folder, command
If WScript.Arguments.Count <> 0 Then WScript.Quit 1
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
folder = files.GetParentFolderName(WScript.ScriptFullName)
If Not files.FileExists(files.BuildPath(folder, "camp-runtime.json")) Then WScript.Quit 1
command = """" & files.BuildPath(folder, "node.exe") & """ """ & files.BuildPath(folder, "packages\bootstrap\launcher.mjs") & """"
WScript.Quit shell.Run(command, 0, True)
