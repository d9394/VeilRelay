' VeilRelay silent starter: hidden node server.js, log -> data\service.log, pid -> data\service.pid
' 端口取自 PORT 环境变量；未设置（或非数字）时使用脚本内置默认值，不向用户显示端口号
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
Dim dir, line, already, pid, tries, toks, i, tmp, port
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
port = Trim(sh.Environment("PROCESS").Item("PORT"))
If port = "" Or Not IsNumeric(port) Then port = "7301"
tmp = "data\service.netstat.tmp"
already = False

sh.Run "cmd /c netstat -ano -p tcp > " & tmp & " 2>&1", 0, True
If fso.FileExists(tmp) Then
  Dim f : Set f = fso.OpenTextFile(tmp, 1)
  Do While Not f.AtEndOfStream
    line = f.ReadLine()
    If InStr(line, ":" & port) > 0 And InStr(line, "LISTENING") > 0 Then already = True : Exit Do
  Loop
  f.Close
End If

If already Then
  MsgBox "VeilRelay 服务已在运行（如需重启请先停止现有服务）。", 48, "VeilRelay"
Else
  sh.Run "cmd /c set ""VEIL_EDGE_PROFILE=cloudflare"" && set ""VEIL_EXTRA_LISTENERS=frp-proxy@127.0.0.1:7391"" && node server.js >> data\service.log 2>&1", 0, False
  pid = "" : tries = 0
  Do While pid = "" And tries < 20
    WScript.Sleep 500
    tries = tries + 1
    sh.Run "cmd /c netstat -ano -p tcp > " & tmp & " 2>&1", 0, True
    If fso.FileExists(tmp) Then
      Dim f2 : Set f2 = fso.OpenTextFile(tmp, 1)
      Do While Not f2.AtEndOfStream
        line = f2.ReadLine()
        If InStr(line, ":" & port) > 0 And InStr(line, "LISTENING") > 0 Then
          toks = Split(line, " ")
          For i = UBound(toks) To 0 Step -1
            If Len(Trim(toks(i))) > 0 Then pid = Trim(toks(i)) : Exit For
          Next
          Exit Do
        End If
      Loop
      f2.Close
    End If
  Loop
  If pid <> "" Then fso.CreateTextFile("data\service.pid", True).Write pid
End If
If fso.FileExists(tmp) Then fso.DeleteFile tmp, True