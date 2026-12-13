# SAF-T Cash Register schema

`SAF-T.xsd` is the official **Danish SAF-T Cash Register XSD v1.0.4** (namespace
`urn:StandardAuditFile-Taxation-CashRegister:DK`), unchanged from SKAT's download
<https://skat.dk/media/1njdfoqm/saf-t.zip>. It is linked from the supplier page:
<https://skat.dk/erhverv/nye-krav-til-digital-salgsregistrering-for-visse-brancher-i-2024/for-leverandoerer-system-til-digital-salgsregistrering>

`npm run saft:validate` validates every generated export against it with `xmllint`.

The schema imports the W3C XML-DSig schema from `http://www.w3.org/TR/xmldsig-core/xmldsig-core-schema.xsd`,
so xmllint needs network access the first time. The exporter does not use `ds:Signature`; it is optional.

When SKAT publishes a new version, replace this file and re-check the exporter in
`src/services/saft.service.js` against the new technical description and code list.
