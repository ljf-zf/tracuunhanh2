Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = scriptDir
command = "cmd.exe /d /c """ & Chr(34) & scriptDir & "\\run-agent.bat" & Chr(34) & " --hidden" & Chr(34)
shell.Run command, 0, False
