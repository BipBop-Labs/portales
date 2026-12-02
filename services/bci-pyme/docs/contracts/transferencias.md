# Supplier transfers in CLP

Observed on 2026-12-02 in the selected company's authenticated dashboard.
Use `businesses list` for the company and `transferencias options --profile <profile> --business-id <id>` for source accounts and authorized contacts.

Supply a private JSON file with businessId, accountId, rut, bank, accountNumber and integer amount in CLP. Copy identifiers as strings from discovery.
The operation pays one saved supplier immediately. Optional message, order and invoice fields are empty.

```text
portales bci-pyme transferencias prepare --profile <profile> --input <private-json>
portales bci-pyme transferencias send --profile <profile> --confirm <confirmation>
```

The business dashboard shortcut Transferir opens the transfer dashboard. Transferir a terceros opens the addressee form. Check the current account, select the authorized destination and enter the amount. Select Proveedores. BCI presets and disables the source selector for a single account. Verify its selected label. If the amount exceeds available funds, BCI offers Guardar instead of Continuar. Stop before saving. The preview stops before Continuar. **Continuar starts BciPass immediately.**

Prepare returns a private, single-use confirmation valid for 15 minutes. Amounts over CLP 300000 add a warning and require the separate send flag `--accept-high-amount`. Send checks the recipient and form again and consumes the preview before clicking. Approve on the phone while the same command runs.

The observed successful result showed Transferencia exitosa on the transfer-result route, with the operation number, CLP amount, recipient RUT, bank, destination account, source account and payment type. The receipt spells Mercado Pago as Mercadopago. On an uncertain outcome inspect Consulta de Transferencias before preparing another payment. Never retry a submission automatically.

On 2026-12-02 the public send command submitted an intended supplier payment once, waited for phone approval and verified the bank receipt in the same session.

The public options and prepare commands were verified against the live portal on the observation date. The verification preview stopped before submission and its single-use confirmation was discarded.
