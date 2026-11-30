param([Parameter(Mandatory=$true)][string]$PayloadPath)
$ErrorActionPreference='Stop'
function Clean([string]$Value){
 if($null -eq $Value){return ''}
 return (($Value -replace '[^\x20-\x7E]',' ') -replace '\s+',' ').Trim()
}
function Result([bool]$Ok,[string]$Message,[string]$Printer='',[string]$ErrorText=''){
 $obj=[ordered]@{ok=$Ok;message=(Clean $Message);printerName=(Clean $Printer);error=(Clean $ErrorText)}
 [Console]::Out.WriteLine((ConvertTo-Json -InputObject $obj -Compress -Depth 4))
}
try{
 if(-not(Test-Path -LiteralPath $PayloadPath)){throw 'Missing QR print payload.'}
 $payload=Get-Content -LiteralPath $PayloadPath -Raw -Encoding UTF8|ConvertFrom-Json
 Add-Type -AssemblyName System.Drawing
 $settings=New-Object System.Drawing.Printing.PrinterSettings
 if([string]$payload.printerName){$settings.PrinterName=[string]$payload.printerName}
 if(-not $settings.IsValid){throw 'Windows printer is not available.'}
 $paper=New-Object System.Drawing.Printing.PaperSize('QR 75 x 100 mm',295,394)
 $settings.DefaultPageSettings.PaperSize=$paper
 $settings.DefaultPageSettings.Landscape=$false
 $settings.DefaultPageSettings.Margins=New-Object System.Drawing.Printing.Margins(0,0,0,0)
 $settings.DefaultPageSettings.Color=$false
 $imagePath=[string]$payload.imagePath
 if(-not(Test-Path -LiteralPath $imagePath)){throw 'QR raster image not found.'}
 $copies=[Math]::Max(1,[Math]::Min(20,[int]$payload.copies))
 $image=New-Object System.Drawing.Bitmap($imagePath)
 $doc=New-Object System.Drawing.Printing.PrintDocument
 $doc.PrinterSettings=$settings
 $doc.DocumentName='QR Studio 75x100mm'
 $doc.PrintController=New-Object System.Drawing.Printing.StandardPrintController
 $doc.DefaultPageSettings.PaperSize=$paper
 $doc.DefaultPageSettings.Landscape=$false
 $doc.DefaultPageSettings.Margins=New-Object System.Drawing.Printing.Margins(0,0,0,0)
 $script:remaining=$copies
 $script:img=$image
 $doc.add_PrintPage({param($sender,$e)
  $bounds=$e.PageBounds
  $pageW=[double]$bounds.Width
  $pageH=[double]$bounds.Height
  $srcW=[double]$script:img.Width
  $srcH=[double]$script:img.Height
  $scale=[Math]::Min(($pageW/$srcW),($pageH/$srcH))
  $drawW=$srcW*$scale
  $drawH=$srcH*$scale
  $x=$bounds.Left+(($pageW-$drawW)/2.0)
  $y=$bounds.Top+(($pageH-$drawH)/2.0)
  $dest=New-Object System.Drawing.RectangleF([single]$x,[single]$y,[single]$drawW,[single]$drawH)
  $e.Graphics.DrawImage($script:img,$dest)
  $script:remaining--
  $e.HasMorePages=($script:remaining -gt 0)
 })
 $doc.Print()
 $image.Dispose()
 $doc.Dispose()
 Result $true ("Spooler accepted {0} QR copy/copies, fitted and centered on 75x100mm." -f $copies) $settings.PrinterName
}catch{
 Result $false '' '' 'GDI could not submit QR print job. Check printer and 75x100mm media.'
 exit 1
}