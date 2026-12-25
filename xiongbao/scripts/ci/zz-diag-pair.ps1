param([string]$Server)
# Windows PowerShell 5.1: fills the app's own pairing form through UI Automation, as a person would.
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$all = [System.Windows.Automation.TreeScope]::Descendants
function Kind($type) { New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $type) }
foreach ($i in 1..60) {
  $app = Get-Process xiongbao-device -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($app) {
    $windows = $A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $app.Id)))
    foreach ($w in $windows) {
      $edits = $w.FindAll($all, (Kind ([System.Windows.Automation.ControlType]::Edit)))
      "try $i window edits=$($edits.Count)"
      if ($edits.Count -ge 3) {
        foreach ($e in $edits) { "  edit id=$($e.Current.AutomationId)" }
        foreach ($e in $edits) {
          $v = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
          if ($e.Current.AutomationId -eq 'server-input') { $v.SetValue($Server) }
          if ($e.Current.AutomationId -eq 'code-input') { $v.SetValue('test') }
        }
        $buttons = $w.FindAll($all, (Kind ([System.Windows.Automation.ControlType]::Button)))
        foreach ($b in $buttons) { if ($b.Current.Name -eq "$([char]0x914D)$([char]0x5BF9)") { $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); 'pressed'; exit 0 } }
        "no button: $(($buttons | ForEach-Object { $_.Current.Name }) -join '|')"
      }
    }
  }
  Start-Sleep 1
}
exit 1
