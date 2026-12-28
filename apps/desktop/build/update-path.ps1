param(
  [ValidateSet('User', 'Machine')][string]$Scope,
  [ValidateSet('add', 'remove')][string]$Action,
  [string]$Target
)

$ErrorActionPreference = 'Stop'
if ($Scope -eq 'Machine') {
  $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey(
    'SYSTEM\CurrentControlSet\Control\Session Manager\Environment', $true)
} else {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  if (!$key -and $Action -eq 'add') {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  }
}
if (!$key) { return }

try {
  $current = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $parts = @($current -split ';' | Where-Object { $_.Trim().TrimEnd('\') -ne $Target })
  if ($Action -eq 'add') {
    if (!$current) { $parts = @() }
    $parts += $Target
  }
  $next = $parts -join ';'
  if ($next -cne $current) {
    $key.SetValue('Path', $next, [Microsoft.Win32.RegistryValueKind]::ExpandString)
  }
} finally {
  $key.Close()
}
