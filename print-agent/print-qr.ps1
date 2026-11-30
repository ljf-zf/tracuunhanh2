param([Parameter(Mandatory=$true)][string]$PayloadPath)
$ErrorActionPreference='Stop'
function Result([bool]$Ok,[string]$Message,[string]$Printer='',[string]$ErrorText=''){[Console]::Out.WriteLine((([ordered]@{ok=$Ok;message=$Message;printerName=$Printer;error=$ErrorText})|ConvertTo-Json -Compress))}
try{
 if(-not(Test-Path -LiteralPath $PayloadPath)){throw 'Missing QR print payload.'}
 $payload=Get-Content -LiteralPath $PayloadPath -Raw -Encoding UTF8|ConvertFrom-Json
 Add-Type -AssemblyName System.Drawing
 $settings=New-Object System.Drawing.Printing.PrinterSettings
 if([string]$payload.printerName){$settings.PrinterName=[string]$payload.printerName}
 if(-not $settings.IsValid){throw "Windows printer not found: '$($settings.PrinterName)'."}
 $paper=$settings.PaperSizes|Where-Object { $_.PaperName -match '^A6($| )' -or (($_.Width -ge 410 -and $_.Width -le 416) -and ($_.Height -ge 580 -and $_.Height -le 586)) }|Select-Object -First 1
 if(-not $paper){throw 'Driver không có khổ A6. Hãy bật/khai báo khổ giấy A6 trong Printing Preferences của máy in.'}
 $settings.DefaultPageSettings.PaperSize=$paper
 $settings.DefaultPageSettings.Landscape=$false
 $settings.DefaultPageSettings.Margins=New-Object System.Drawing.Printing.Margins(0,0,0,0)
 $settings.DefaultPageSettings.Color=$false
 $imagePath=[string]$payload.imagePath
 if(-not(Test-Path -LiteralPath $imagePath)){throw 'QR raster image not found.'}
 $copies=[Math]::Max(1,[Math]::Min(20,[int]$payload.copies))
 $image=New-Object System.Drawing.Bitmap($imagePath);$image.SetResolution(203,203)
 $doc=New-Object System.Drawing.Printing.PrintDocument
 $doc.PrinterSettings=$settings;$doc.DocumentName='QR Studio A6';$doc.PrintController=New-Object System.Drawing.Printing.StandardPrintController
 $script:remaining=$copies;$script:img=$image
 $doc.add_PrintPage({param($sender,$e)
  $e.Graphics.PageUnit=[System.Drawing.GraphicsUnit]::Display
  $e.Graphics.DrawImageUnscaled($script:img,0,0)
  $script:remaining--
  $e.HasMorePages=($script:remaining -gt 0)
 })
 $doc.Print();$image.Dispose();$doc.Dispose()
 Result $true ("Windows Print Spooler đã tiếp nhận {0} bản A6." -f $copies) $settings.PrinterName
}catch{Result $false '' '' $_.Exception.Message;exit 1}