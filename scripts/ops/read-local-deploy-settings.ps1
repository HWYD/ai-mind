$settingsPath = Join-Path $PSScriptRoot "../../.env.deploy.local.psd1"

if (Test-Path -LiteralPath $settingsPath -PathType Leaf) {
  Import-PowerShellDataFile -LiteralPath $settingsPath -ErrorAction Stop
}
else {
  @{}
}
