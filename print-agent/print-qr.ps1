param([Parameter(Mandatory=$true)][string]$PayloadPath)
$ErrorActionPreference='Stop'
function Clean([string]$Value){ if($null -eq $Value){return ''}; return (($Value -replace '[\x00-\x1F\x7F]+',' ') -replace '\s+',' ').Trim() }
function Result([bool]$Ok,[string]$Message,[string]$Printer='',[string]$ErrorText=''){
 $obj=[ordered]@{ok=$Ok;message=(Clean $Message);printerName=(Clean $Printer);error=(Clean $ErrorText)}
 $json=ConvertTo-Json -InputObject $obj -Compress -Depth 4
 [Console]::Out.WriteLine($json)
}
try{
 if(-not(Test-Path -LiteralPath $PayloadPath)){throw 'Missing QR print payload.'}
 $payload=Get-Content -LiteralPath $PayloadPath -Raw -Encoding UTF8|ConvertFrom-Json
 Add-Type -AssemblyName System.Drawing
 $settings=New-Object System.Drawing.Printing.PrinterSettings
 if([string]$payload.printerName){$settings.PrinterName=[string]$payload.printerName}
 if(-not $settings.IsValid){throw "Windows printer not found: '$($settings.PrinterName)'."}
 $paper=New-Object System.Drawing.Printing.PaperSize('QR 75 x 100 mm',295,394)
 $settings.DefaultPageSettings.PaperSize=$paper
 $settings.DefaultPageSettings.Landscape=$false
 $settings.DefaultPageSettings.Margins=New-Object System.Drawing.Printing.Margins(0,0,0,0)
 $settings.DefaultPageSettings.Color=$false
 $imagePath=[string]$payload.imagePath
 if(-not(Test-Path -LiteralPath $imagePath)){throw 'QR raster image not found.'}
 $copies=[Math]::Max(1,[Math]::Min(20,[int]$payload.copies))
 $image=New-Object System.Drawing.Bitmap($imagePath)
 $image.SetResolution(203,203)
 $doc=New-Object System.Drawing.Printing.PrintDocument
 $doc.PrinterSettings=$settings
 $doc.DocumentName='QR Studio 75x100mm'
 $doc.PrintController=New-Object System.Drawing.Printing.StandardPrintController
 $doc.DefaultPageSettings.PaperSize=$paper
 $script:remaining=$copies
 $script:img=$image
 $doc.add_PrintPage({param($sender,$e)
  $e.Graphics.PageUnit=[System.Drawing.GraphicsUnit]::Display
  $e.Graphics.DrawImageUnscaled($script:img,0,0)
  $script:remaining--
  $e.HasMorePages=($script:remaining -gt 0)
 })
 $doc.Print()
 $image.Dispose()
 $doc.Dispose()
 Result $true ("Windows Print Spooler đã tiếp nhận {0} bản QR khổ 75 x 100 mm." -f $copies) $settings.PrinterName
}catch{
 $msg=$_.Exception.Message
 if($_.InvocationInfo -and $_.InvocationInfo.PositionMessage){$msg += ' '+$_.InvocationInfo.PositionMessage}
 Result $false '' '' $msg
 exit 1
}