# SAF-T Cash Register schema

Put the **official Danish SAF-T Cash Register XSD** from the Danish authorities in this folder
(for example `SAF-T_Cash_Register.xsd`, plus any XSD files it imports).

`npm run saft:validate` (also run in CI after the test suite) then validates every generated
export against it. Without an XSD it only checks that the XML is well-formed.

The XSD is not included here because the exporter must be checked against the version the authorities
currently publish, and that needs a compliance review: see the "Official SAF-T" item in the plan.
