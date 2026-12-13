# Validates SAF-T XML files against an XSD with .NET (fallback for Windows without xmllint).
#   powershell -NoProfile -File scripts/validate-saft.ps1 -Xsd <schema.xsd> <file.xml> [...]
# The W3C XML-DSig import is replaced by a stub: the exporter never writes ds:Signature.
param(
  [Parameter(Mandatory = $true)][string]$Xsd,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Files
)
$stub = '<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema" targetNamespace="http://www.w3.org/2000/09/xmldsig#" elementFormDefault="qualified"><xsd:element name="Signature" type="xsd:anyType"/></xsd:schema>'
$set = New-Object System.Xml.Schema.XmlSchemaSet
$set.XmlResolver = $null
[void]$set.Add([System.Xml.Schema.XmlSchema]::Read((New-Object IO.StringReader $stub), $null))
$schemaSettings = New-Object System.Xml.XmlReaderSettings
$schemaSettings.DtdProcessing = 'Ignore'
$schemaReader = [System.Xml.XmlReader]::Create($Xsd, $schemaSettings)
[void]$set.Add([System.Xml.Schema.XmlSchema]::Read($schemaReader, $null))
$schemaReader.Close()
$set.Compile()

$invalid = 0
foreach ($file in $Files) {
  $errors = New-Object System.Collections.ArrayList
  $settings = New-Object System.Xml.XmlReaderSettings
  $settings.ValidationType = 'Schema'
  $settings.Schemas = $set
  $settings.ValidationFlags = $settings.ValidationFlags -bor [System.Xml.Schema.XmlSchemaValidationFlags]::ProcessIdentityConstraints -bor [System.Xml.Schema.XmlSchemaValidationFlags]::ReportValidationWarnings
  # Warnings count as failures: an element without schema information (wrong namespace) is only a warning in .NET.
  $settings.add_ValidationEventHandler({ param($o, $e) [void]$errors.Add("$($e.Severity) line $($e.Exception.LineNumber): $($e.Message)") })
  try {
    $reader = [System.Xml.XmlReader]::Create($file, $settings)
    while ($reader.Read()) {}
    $reader.Close()
  } catch {
    [void]$errors.Add($_.Exception.Message)
  }
  $name = Split-Path $file -Leaf
  if ($errors.Count -eq 0) {
    Write-Output "  OK      $name"
  } else {
    $invalid++
    Write-Output "  INVALID $name"
    $errors | Select-Object -First 10 | ForEach-Object { Write-Output "          $_" }
  }
}
exit $(if ($invalid) { 1 } else { 0 })
