# Pizza POS: installed supermarket till

Approved 28 Dec 2026 ("Build this design"), then extended by the owner the same day: this is the product sold on the
Pizza POS page, and it must generate KRA eTIMS receipts.

## Why
The Pizza POS page sells an online till that needs internet. Supermarkets need one that is installed, keeps selling when
a link drops, holds a very large catalogue and can be shaped to any shop in any country without code.

## What it does
- **Till:** scan or search, weighed items and scale labels, line and cart discounts, promo prices, held sales, refunds,
  split payments, receipts, cash drawer. Touch and keyboard.
- **Many tills, one shop:** the shop computer holds the master data. Installed tills keep a full copy, sell without the
  shop computer and catch up later. Phones and tablets can open the till in a browser on the shop network.
- **Back office:** products, CSV/Excel import, stock, customers with credit accounts, suppliers on deliveries, expenses,
  staff PINs with custom roles, cash-up (X and Z reports), sales and profit reports, exports.
- **Points:** built-in scheme, or an outside system connected from a settings screen. Points earned while it is down are
  queued and sent later. Points cannot be *spent* unless the balance can be checked.
- **Customising without code:** name, logo, colours, light/dark, density, layout, language and every word, currency,
  taxes, receipt, payment types, quick buttons, action buttons, extra product fields, scale label formats.
- **Footer:** gold Pizza Technologies logo, "Powered by Pizza Technologies", name linked to
  https://pizzatechnologies.dpdns.org. Not removable from settings.
- **eTIMS:** see below.

## eTIMS rules (KRA OSCU/VSCU v2.0 and TIS v2.0, April 2023)
- Works with OSCU (KRA's server) and VSCU (KRA's program on the shop computer, signs up to 24 h without internet).
- A tax receipt prints only after KRA's unit has signed it (TIS 6.7, 10). If it cannot, the default is to stop; the owner
  can choose to keep selling, which prints an order slip marked as not a receipt and signs later.
- Invoice numbers are allocated one at a time, in order, only when submitting.
- Receipt carries CU ID, CU invoice number, internal data and signature (dashes every 4), counters, QR code, tax table.
- Goods cannot be sold beyond recorded stock (6.29). One credit note per sale (6.16). Reprints say COPY and
  "THIS IS NOT AN OFFICIAL RECEIPT" (6.17, 11).
- We never invent a signature. Without KRA credentials the test suite uses a simulated KRA server and nothing else.

## Constraints
- 10,000,000 products: a barcode scan must feel instant, a name search must take about a tenth of a second or less.
- Windows 10+, macOS and Linux, 64-bit. No native modules, so one codebase builds everywhere.
- Money is whole minor units, quantity is thousandths. No floating-point totals.

## Not in this version
Automatic M-Pesa or card charging, tax links for other countries, code-signing certificates, branches and transfers
between branches, a cloud dashboard, restaurant tables and kitchen tickets, eTIMS training and proforma receipts.

## Approaches
1. **Installed app around a local server (chosen).** Same program on all three systems, sells offline, drives printers,
   and phones can still use it through a browser. Larger download.
2. Website only. Easiest to update, but cannot reliably sell offline or open a cash drawer.
3. A separate native app per system. Smallest and fastest, three times the work for the same result.

## Builder's calls
TypeScript throughout; Node's built-in SQLite; React; Electron. Typeface Archivo, bundled so it works offline.

## Measured with 10,000,000 products

`npm run bench 10000000` on a 4-core Linux machine, 28 December 2026, on the real schema and import path.

| Action | Typical | Slowest 1% |
| --- | --- | --- |
| Scan a barcode | 0.02 ms | 0.07 ms |
| Search, first letters | 0.37 ms | 2.22 ms |
| Search, two words | 50 ms | 89 ms |
| Search, three words | 67 ms | 124 ms |
| Open a category | 0.35 ms | 0.71 ms |
| Finish a 20-item sale | 3.1 ms | 22 ms |

Import took 9 minutes with 0 rows skipped, other tills waited at most 1.3 seconds during it, the database is 1.83 GB, and the app used 244 MB of memory.
