$ErrorActionPreference = 'Stop'
$src = 'D:\dsh\selfstudy\dsh-selfstudy\fixtures\slides-linear-algebra.pptx'
$dst = 'D:\dsh\selfstudy\dsh-selfstudy\fixtures\slides-linear-algebra.pdf'
$app = New-Object -ComObject PowerPoint.Application
try {
  # PowerPoint refuses to run fully headless, but an invisible window works.
  $pres = $app.Presentations.Open($src, $true, $false, $false)
  $pres.SaveAs($dst, 32)   # ppSaveAsPDF
  $pres.Close()
  Write-Output "ok $dst"
} finally {
  $app.Quit()
  [System.Runtime.InteropServices.Marshal]::ReleaseComObject($app) | Out-Null
}
