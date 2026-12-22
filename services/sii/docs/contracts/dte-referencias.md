# SII factura draft references (MIPYME portal)

- Observation date: 2026-10-20
- Live validation: `dte borrador options`, one `dte preview` and one `dte borrador save` with an `HES` reference, then the saved draft reopened read-only with the reference intact
- Effect: draft write only; nothing is signed or issued
- Operations: `dte.borrador.options`, `dte.borrador.save`, `dte.preview` (JSON `referencias`)
- Adapter: `services/sii/src/portal/dte-mipyme.ts` (`fillScript`, `fetchReferenciaTipos`)

## Observed flow

1. The factura form (`mipeGenFacEx.cgi`) has a `REF_SI_NO` checkbox. Its `onclick` (`printReferencias()`) draws exactly three reference rows, or removes them when unchecked. Only drawn rows are serialized.
2. Each row `n` (`001`–`003`) has `EFXP_TPO_DOC_REF_00n` (select), `EFXP_IND_GLOBAL_00n`, `EFXP_FOLIO_REF_00n` (maxlength 18), `EFXP_RAZON_REF_00n` (maxlength 90) and a date made of `cbo_dia_boleta_ref_0n`, `cbo_mes_boleta_ref_0n` and `cbo_anio_boleta_ref_0n`. The selects copy their value into the hidden `EFXP_FCH_REF_00n` (`YYYY-MM-DD`) through `actulizaFecha`. Every field's inline `onchange` also calls `insArrReferen`, so the adapter sets the value and then fires `change`.
3. The type select offers DTE codes (`30`–`61`, `103`), `801`–`823` (`801` = Orden de Compra) and the non-numeric `HES` (Hoja Entrada Servicio). The year select offered only 2024–2027 on the observation date. `dte borrador options` reads this list live.
4. `validaFacEx` → `validaRefernecias` validates the rows: row 1 is required when the box is checked, and folios must be numeric for DTE types. Its alert text is passed through unchanged.
5. The preview PDF prints each row as `TipoDoc. HES N° <folio> del <fecha>`. A reopened draft (`ES_BORR=TRUE`) arrives with `REF_SI_NO` checked and the stored values.

## Adapter rules

- When `referencias` is omitted, the form's references are left unchanged. An empty list unchecks the box. A list fills its rows and clears the remaining ones.
- Type and date selects are matched by exact option value. If a value is missing, the fill fails before any write and lists the offered values.
- The hidden date must equal the requested date after the selects change; otherwise the result is "scraper roto".

## Data handling

Reference folios, receptor identity and amounts are private. Examples in this repository use synthetic values only.
