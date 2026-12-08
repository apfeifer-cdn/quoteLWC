# Quote V2 production rollout

Objects, fields, the `Quote_Cost_Data_Admin` permission set and custom metadata are already
in production. This runbook covers the rest: the cost data, the code, verification and
rollback. Set `PROD` to your production alias before you start:

```bash
export PROD=prod
```

Run every command from `quoteLWC/` (the folder with `sfdx-project.json`) unless a step says
otherwise.

## The plan in one line

Load the cost data first (users see no change, because the code in production ignores the
new fields), validate the code deploy during the day, then quick-deploy it in a quiet window.
The deploy takes seconds and users only need to refresh.

| Step | When | User impact |
| --- | --- | --- |
| 0. Check the tier records | Now | Possibly already affecting users, see below |
| 1. Save a rollback copy | Any time | None |
| 2. Load cost data | Any time | None |
| 3. Validate the code deploy | Any time, up to 10 days before step 4 | None |
| 4. Quick deploy | Quiet window | Users refresh the page |
| 5. Smoke test | Right after step 4 | None |

## 0. Check the tier records now

The five `Tier_Adjustment__mdt` records for tiers above 1008 changed from `Percent` to
`Margin`. The pricing card in production does not know the `Margin` type. **If those records
are already in production, standard (non-Quick Turn) products currently show blank prices
for 2592 and up.**

```bash
sf data query --target-org $PROD --query "SELECT DeveloperName, Adjustment_Type__c, Percent_Discount__c, Margin_Reduction__c FROM Tier_Adjustment__mdt WHERE Quantity__c > 1008"
```

- `Percent`: nothing is wrong. Step 4 deploys the new records together with the code.
- `Margin`: either finish steps 3 and 4 soon, or put the old records back until then (this
  takes seconds and runs no tests):

```bash
cd ../docs/deploy/rollback && sf project deploy start --source-dir force-app --target-org $PROD
```

## 1. Save a rollback copy of what production runs today

```bash
sf project retrieve start --target-org $PROD --output-dir ../docs/deploy/rollback-prod \
  --metadata LightningComponentBundle:productPricingCard LightningComponentBundle:quoteEstimator \
  LightningComponentBundle:quoteProductSelector LightningComponentBundle:quoteSummary \
  ApexClass:QuoteProductController ApexClass:QuoteProductControllerTest ApexClass:ProductImageController
```

Keep this folder until the rollout is signed off. Do not commit it to the branch.

## 2. Load the cost data

The load files in `docs/costing/load` carry **sandbox** Ids. `docs/deploy/build_prod_loads.py`
matches every row to a production record by `ProductCode` (products) or `Name`
(manufacturers) and writes files that hold only the Id and the loaded fields.

Without Python: `docs/deploy/production_cost_load.xlsx` does the same matching with lookup
formulas. Paste the two query results into it, fix any red rows, save each load sheet as CSV
and load it with Data Loader. Its Instructions sheet has the steps.

### 2a. Give the loader access

```bash
sf org assign permset --name Quote_Cost_Data_Admin --target-org $PROD
```

Add `--on-behalf-of <username>` for anyone else who maintains costs.

### 2b. Export production Ids and build the load files

```bash
cd ../docs/deploy
python3 build_prod_loads.py --print-queries
```

Run the two printed queries against production:

```bash
sf data query --target-org $PROD --result-format csv --query "<Product2 query>" > prod_products.csv
```

```bash
sf data query --target-org $PROD --result-format csv --query "<mfg__c query>" > prod_manufacturers.csv
```

```bash
python3 build_prod_loads.py --products prod_products.csv --manufacturers prod_manufacturers.csv --out prod-load
```

The script stops and writes nothing if a row matches no production record, or more than one
active record. Fix the source file, or add `--allow-missing` to load the rest and fix those
rows later. Known gap: **`1800CT` has no Id in the sandbox**. If it does not exist in
production either, it is reported and left out.

Check `docs/costing/load/manufacturer_charges.csv` against the MLMX QT values in the sandbox
before loading. It holds the values set during sandbox testing.

### 2c. Load

Product2 and mfg__c updates are keyed on Id, so re-running them is safe. Blank cells leave a
field unchanged.

```bash
sf data upsert bulk --target-org $PROD --sobject Product2 --external-id Id --file prod-load/prod_blank_fob.csv --wait 10
```

```bash
sf data upsert bulk --target-org $PROD --sobject Product2 --external-id Id --file prod-load/prod_decoration_costs.csv --wait 10
```

```bash
sf data upsert bulk --target-org $PROD --sobject mfg__c --external-id Id --file prod-load/prod_manufacturer_charges.csv --wait 10
```

Upcharges are inserts. Run this only if the query returns 0, or you will create duplicates:

```bash
sf data query --target-org $PROD --query "SELECT COUNT() FROM Manufacturer_Upcharge__c WHERE Manufacturer__r.Name = 'MLMX QT'"
```

```bash
sf data import bulk --target-org $PROD --sobject Manufacturer_Upcharge__c --file prod-load/prod_manufacturer_upcharges.csv --wait 10
```

The Product2 updates fire the Product2 automation in production (ProductOpportunityTrigger,
Match Manufacturer, Add Products to Pricebook). About 55 rows is small, but load outside
peak hours and check for flow error emails afterwards.

### 2d. Verify

```bash
sf data query --target-org $PROD --query "SELECT COUNT() FROM Product2 WHERE Blank_FOB__c != null"
```

```bash
sf data query --target-org $PROD --query "SELECT COUNT() FROM Product2 WHERE Main_Decoration_Cost__c != null OR Additional_Location_Cost__c != null"
```

```bash
sf data query --target-org $PROD --query "SELECT Manufacturer__r.Name, Quantity_Lower_Bound__c, Quantity_Upper_Bound__c, Upcharge_Type__c, Value__c FROM Manufacturer_Upcharge__c ORDER BY Quantity_Lower_Bound__c"
```

Expect 34 or 35 Blank FOB rows (35 if `1800CT` was matched), 19 decoration rows and 4 upcharges.

Every manufacturer used by a Quick Turn or North American Custom product needs its LDP
charges filled in. Otherwise the card says the charges are missing and shows no LDP. This
lists them:

```bash
sf data query --target-org $PROD --query "SELECT Manufacturer__r.Name, COUNT(Id) FROM Product2 WHERE IsActive = true AND Special_Program_SAP__c LIKE '%quick%' GROUP BY Manufacturer__r.Name"
```

## 3. Validate the code deploy

Run this from `quoteLWC/` again. This is a check-only deploy. It runs the tests in production and changes nothing.

```bash
sf project deploy validate --target-org $PROD --test-level RunSpecifiedTests \
  --tests QuoteProductControllerTest --tests QuoteCostServiceTest \
  --source-dir force-app/main/default/classes/QuoteCostService.cls \
  --source-dir force-app/main/default/classes/QuoteCostServiceTest.cls \
  --source-dir force-app/main/default/classes/QuoteProductController.cls \
  --source-dir force-app/main/default/classes/QuoteProductControllerTest.cls \
  --source-dir force-app/main/default/classes/ProductImageController.cls \
  --source-dir force-app/main/default/lwc/productPricingCard \
  --source-dir force-app/main/default/lwc/quoteEstimator \
  --source-dir force-app/main/default/lwc/quoteProductSelector \
  --source-dir force-app/main/default/lwc/quoteSummary \
  --source-dir force-app/main/default/customMetadata
```

Only changed components are listed. The Visualforce pages, the other Apex classes and the
`Create_Quote_From_Opportunity` flow are unchanged. Deploying the flow would also add a new
Draft version.

Note the job Id it prints. If validation fails on code coverage for `ProductImageController`
(the two test classes only exercise part of it), add production's existing test class for it
with another `--tests` flag and validate again.

A validation stays usable for 10 days. It is invalidated if any other Apex is deployed to
production in the meantime.

## 4. Quick deploy (the actual rollout)

Pick a quiet window. Ask anyone with the Create Quote wizard open to finish or close it.

```bash
sf project deploy quick --target-org $PROD --job-id <job Id from step 3>
```

It takes seconds and runs no tests again. Afterwards users refresh the browser (Ctrl+F5).
The tier list is cached in the browser, so a page left open keeps showing the old tiers until
it is refreshed.

## 5. Smoke test (about 10 minutes)

Use a user with a rep profile, not an admin.

1. **Quick Turn:** quote 1850MB with 3D Embroidery at a 144 minimum. The decoration screen
   shows one price at 144 pcs and no cost box. The card's columns are Price, Margin and Est.
   LDP, the LDPs read 144: 5.3793, 288: 4.9394, 576/1008: 4.4995, and every tier above 1008
   steps down 2/3/5/7/12 margin points from 1008.
2. **North American Custom** (`Special_Program_SAP__c = QuickTurnNAC`): there is no Air,
   prices equal LDP / (1 - account base margin), and the LDP is editable.
3. **Standard product:** Air still shows up to 1008, and the tiers above 1008 have prices
   (not blanks).
4. **Create the quote:** the PDF has no Air for Quick Turn or NAC, the edited description is
   saved to `Product2.Description`, and `QuoteLineItem.Cost_Snapshot__c` is filled in.

## Rollback

Pick the smallest step that fixes the problem. None of these touch quotes that were already
created.

| Problem | Rollback | Tests run |
| --- | --- | --- |
| The new screens misbehave | Redeploy the four LWCs from `rollback-prod` (step 1) **and** the old tier records (step 0). The new Apex stays but is no longer called. | None |
| The PDF is wrong | Also redeploy `ProductImageController` from `rollback-prod` | Its test class |
| The cost data is wrong | Fix the CSV and re-run step 2c. Delete upcharges in Setup or with the CLI. | None |

The LWC rollback is safe because no existing Apex method was removed or changed signature.
`getQuickTurnCosts` was only added, and `getProducts` is called imperatively. Both the LWCs
and the tier records must go back together, because the old card leaves `Margin` tiers blank.

To roll back the screens, copy the four retrieved LWC bundle folders from `rollback-prod`
into `docs/deploy/rollback/force-app/main/default/lwc/`. That folder is its own small project
and already holds the old tier records. Then:

```bash
cd ../docs/deploy/rollback && sf project deploy start --source-dir force-app --target-org $PROD
```

Copy the LWCs in only when you need to roll back, because step 0 deploys the same folder. To clear the loaded costs, upsert the same files with `#N/A` in place of
each value.
