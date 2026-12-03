' Запуск оверлея без окна терминала. Дважды щёлкни по файлу.
' Перед первым запуском один раз выполни в папке проекта: npm run build
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
sh.Run """" & dir & "\node_modules\electron\dist\electron.exe"" """ & dir & """", 0, False
