import { LightningElement, api, track } from 'lwc';
import getEstimatorProduct from '@salesforce/apex/QuoteProductController.getEstimatorProduct';
import getDecorationOptions from '@salesforce/apex/QuoteProductController.getDecorationOptions';
import getEstimatedPrice from '@salesforce/apex/QuoteProductController.getEstimatedPrice';
import getQuickTurnCosts from '@salesforce/apex/QuoteProductController.getQuickTurnCosts';

// Estimator__c picklist values for decoration usage filtering
const USAGE_ANY = 'Decoration';
const USAGE_MAIN = 'Decoration_Main';
const USAGE_ADDL = 'Decoration_Additional';

export default class QuoteEstimator extends LightningElement {
    @api product;       // Opportunity Product2 record with CDN_Style_ID_SAP__c, LDP_SAP__c, etc.

    // Quantity the estimate is shown at: the smallest tier selected for this quote.
    @api minQuantity;
    // Tier the list price applies to (PurchaseQuantityRule minimum on the base style).
    @api anchorQuantity;
    // { [quantity]: dollars off the list price } for the base style.
    @api scheduleAdjustments;
    // Manufacturer whose charges and upcharges drive the LDP estimate.
    @api manufacturerId;
    // Quantity tiers on this quote; LDP is estimated for each.
    @api quantities;
    // true for North American Custom: no list price, sell price is cost-plus.
    @api costOnly = false;

    // Internal state
    estimatorProduct = null;    // matched Product2 where ProductCode = CDN_Style_ID_SAP__c
    decorationProducts = [];    // all decoration Product2 records
    selectedMainDecoration = null;
    @track selectedAdditionalDecorations = [];
    estimateResult = null;      // { totalPrice, items[] }
    costResult = null;          // QuoteCostService.CostResult
    _requestSeq = 0;            // discards responses from superseded requests
    isLoading = false;
    errorMessage = '';
    _initialized = false;

    // --- Computed Properties ---

    get productName() {
        return this.product?.Name || '';
    }

    get productCode() {
        return this.product?.ProductCode || '';
    }

    get productImageUrl() {
        return this.product?.Image_SAP__c || null;
    }

    get ldp() {
        return this.product?.LDP_SAP__c || 0;
    }

    get cdnStyleId() {
        return this.product?.CDN_Style_ID_SAP__c || '';
    }

    get hasEstimatorProduct() {
        return this.estimatorProduct != null;
    }

    get estimatorProductName() {
        return this.estimatorProduct?.Name || '';
    }

    get mainDecorationOptions() {
        return this.decorationProducts
            .filter(p => p.Estimator__c === USAGE_ANY || p.Estimator__c === USAGE_MAIN)
            .map(p => ({ label: p.Name, value: p.Id }));
    }

    get additionalDecorationOptions() {
        return this.decorationProducts
            .filter(p => p.Estimator__c === USAGE_ANY || p.Estimator__c === USAGE_ADDL)
            .map(p => ({ label: p.Name, value: p.Id }));
    }

    get hasAdditionalDecorationOptions() {
        return this.additionalDecorationOptions.length > 0;
    }

    get hasSelectedAdditionalDecorations() {
        return this.selectedAdditionalDecorations.length > 0;
    }

    get hasEstimate() {
        return this.estimateResult != null;
    }

    get estimateItems() {
        if (!this.estimateResult) return [];
        // Every line is shown at the selected quantity. The quantity adjustment (and
        // nickel rounding) lands on the first line, the base style with its main
        // decoration, so the lines add up to the estimated unit price.
        const items = this.estimateResult.items || [];
        const otherLines = items.slice(1).reduce((sum, item) => sum + (Number(item.price) || 0), 0);
        return items.map((item, idx) => ({
            ...item,
            price: idx === 0 && this.priceAtQuantity != null
                ? this.round4(this.priceAtQuantity - otherLines)
                : item.price,
            key: 'item-' + idx
        }));
    }

    get hasMultipleItems() {
        return this.estimateItems.length > 1;
    }

    get priceColumnLabel() {
        return 'Unit Price at ' + this.displayQuantity + ' pcs';
    }

    get estimateTotalPrice() {
        return this.estimateResult?.totalPrice || 0;
    }

    get isConfirmDisabled() {
        if (this.isLoading) return true;
        if (this.costOnly) return !this.selectedMainDecoration;
        return !this.hasEstimate;
    }

    get showPriceBreakdown() {
        return this.hasEstimate && !this.costOnly;
    }

    get showNoEstimatorActions() {
        return !this.isLoading && !this.hasEstimatorProduct;
    }

    get canContinueWithoutEstimator() {
        // Cost-only products can still be quoted from a manually entered LDP.
        return this.costOnly && !this.isLoading && !this.hasEstimatorProduct;
    }

    // --- Selected-quantity price ---

    get effectiveAnchorQuantity() {
        // Mirrors productPricingCard: the list price sits on the anchor tier, 144 by default.
        return this.anchorQuantity != null ? Number(this.anchorQuantity) : 144;
    }

    get displayQuantity() {
        const min = Number(this.minQuantity);
        return min > 0 ? min : this.effectiveAnchorQuantity;
    }

    get quantityAdjustment() {
        if (this.displayQuantity === this.effectiveAnchorQuantity) return 0;
        const adj = this.scheduleAdjustments ? Number(this.scheduleAdjustments[this.displayQuantity]) : NaN;
        return isNaN(adj) ? 0 : adj;
    }

    get priceAtQuantityLabel() {
        return 'Estimated Unit Price';
    }

    // Price at the selected minimum quantity, using the same rule as the pricing card.
    get priceAtQuantity() {
        if (!this.estimateResult) return null;
        return this.roundNickel(this.estimateResult.totalPrice - this.quantityAdjustment);
    }

    // --- Lifecycle ---

    connectedCallback() {
        if (!this._initialized) {
            this._initialized = true;
            this.loadEstimatorData();
        }
    }

    // --- Data Loading ---

    async loadEstimatorData() {
        this.isLoading = true;
        this.errorMessage = '';

        try {
            // Find the estimator product matching this opportunity product's CDN style
            const estProduct = await getEstimatorProduct({ cdnStyleId: this.cdnStyleId });
            if (!estProduct) {
                this.errorMessage = 'No estimator product found matching style ID: ' + this.cdnStyleId;
                this.isLoading = false;
                return;
            }
            this.estimatorProduct = estProduct;

            // Load decoration options
            const decorations = await getDecorationOptions({ estimatorProductId: estProduct.Id });
            this.decorationProducts = decorations || [];

            if (this.decorationProducts.length === 0) {
                this.errorMessage = 'No decoration options found for this product.';
            }
        } catch (error) {
            this.errorMessage = this.reduceErrors(error);
        } finally {
            this.isLoading = false;
        }
    }

    // --- Event Handlers ---

    handleMainDecorationChange(event) {
        this.selectedMainDecoration = event.detail.value;
        this.estimateResult = null;
        this.costResult = null;
        this.loadEstimate();
    }

    handleAdditionalDecorationChange(event) {
        const selectedId = event.detail.value;
        const product = this.decorationProducts.find(p => p.Id === selectedId);
        if (product) {
            this.selectedAdditionalDecorations = [
                ...this.selectedAdditionalDecorations,
                { id: product.Id, name: product.Name, key: Date.now() + '-' + Math.random() }
            ];
            this.loadEstimate();
        }
        // Reset the combobox
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        setTimeout(() => {
            const combo = this.template.querySelector('[data-id="addl-decoration-combo"]');
            if (combo) combo.value = null;
        }, 0);
    }

    handleRemoveDecoration(event) {
        const removeKey = event.currentTarget.dataset.key;
        this.selectedAdditionalDecorations = this.selectedAdditionalDecorations.filter(
            d => d.key !== removeKey
        );
        this.loadEstimate();
    }

    async loadEstimate() {
        if (!this.selectedMainDecoration || !this.estimatorProduct) {
            this.estimateResult = null;
            this.costResult = null;
            return;
        }

        const seq = ++this._requestSeq;
        this.isLoading = true;
        this.errorMessage = '';

        const additionalIds = this.selectedAdditionalDecorations.map(d => d.id);

        // Price and cost are independent: a missing cost never blocks the price.
        const pricePromise = this.costOnly
            ? Promise.resolve(null)
            : getEstimatedPrice({
                estimatorProductId: this.estimatorProduct.Id,
                mainDecorationId: this.selectedMainDecoration,
                additionalDecorationIds: additionalIds
            });
        const costPromise = getQuickTurnCosts({
            estimatorProductId: this.estimatorProduct.Id,
            mainDecorationId: this.selectedMainDecoration,
            additionalDecorationIds: additionalIds,
            manufacturerId: this.manufacturerId || null,
            quantities: this.costQuantities
        }).catch(() => ({
            available: false,
            message: 'LDP could not be estimated.',
            warnings: [],
            lines: [],
            tiers: []
        }));

        try {
            const [price, cost] = await Promise.all([pricePromise, costPromise]);
            if (seq !== this._requestSeq) return;
            this.estimateResult = price;
            this.costResult = cost;
        } catch (error) {
            if (seq !== this._requestSeq) return;
            this.errorMessage = this.reduceErrors(error);
            this.estimateResult = null;
            this.costResult = null;
        } finally {
            if (seq === this._requestSeq) this.isLoading = false;
        }
    }

    // --- North American Custom LDP build-up ---
    // Same shape as the Quick Turn price build-up, but in cost: the blank's landed cost
    // (its FOB with the quantity upcharge, percent charges and every per-piece charge)
    // plus each decoration's landed cost (its FOB with the upcharge and percent charges).
    // The lines add up to the estimated LDP at the selected minimum quantity.

    get showLdpBreakdown() {
        return this.costOnly && !!this.costResult && !this.isLoading;
    }

    get ldpBreakdownAvailable() {
        return !!this.ldpBreakdownTier;
    }

    get ldpBreakdownMessage() {
        return this.costResult?.message || 'LDP could not be estimated for this combination.';
    }

    get ldpBreakdownTier() {
        const cost = this.costResult;
        if (!cost?.available || !cost.lines?.length) return null;
        const tier = (cost.tiers || []).find(t => Number(t.quantity) === this.displayQuantity);
        return tier && tier.ldp != null ? tier : null;
    }

    get ldpBreakdownItems() {
        const tier = this.ldpBreakdownTier;
        if (!tier) return [];
        const cost = this.costResult;
        const multiplier = tier.upchargeType === 'Multiplier' && tier.upchargeValue != null
            ? Number(tier.upchargeValue) : 1;
        const landed = 1 + (Number(cost.percentCharges) || 0);
        const decorations = cost.lines.slice(1).map((line, idx) => ({
            key: 'ldp-' + (idx + 1),
            label: line.label,
            price: this.round4((Number(line.cost) || 0) * multiplier * landed)
        }));
        const decorationTotal = decorations.reduce((sum, d) => sum + d.price, 0);
        // The blank carries any dollar upcharge, the per-piece charges and the rounding,
        // so the lines always add up to the LDP the pricing card uses.
        const blank = {
            key: 'ldp-0',
            label: cost.lines[0].label,
            price: this.round4(Number(tier.ldp) - decorationTotal)
        };
        return [blank, ...decorations];
    }

    get ldpBreakdownTotal() {
        return this.ldpBreakdownTier ? Number(this.ldpBreakdownTier.ldp) : null;
    }

    get ldpColumnLabel() {
        return 'LDP at ' + this.displayQuantity + ' pcs';
    }

    get ldpBreakdownWarnings() {
        const warnings = this.costResult?.warnings;
        return warnings?.length ? warnings.join(' ') : null;
    }

    get costQuantities() {
        const set = new Set((this.quantities || []).map(Number).filter(q => q > 0));
        set.add(this.displayQuantity);
        return [...set];
    }

    handleConfirmEstimate() {
        if (this.isConfirmDisabled) return;

        this.dispatchEvent(new CustomEvent('estimatecomplete', {
            detail: {
                // List price on the anchor tier; the pricing card derives every tier from it.
                estimatedUnitPrice: this.estimateResult ? this.estimateResult.totalPrice : null,
                estimatorProductId: this.estimatorProduct.Id,
                mainDecorationId: this.selectedMainDecoration,
                additionalDecorationIds: this.selectedAdditionalDecorations.map(d => d.id),
                breakdown: this.estimateResult
                    ? this.estimateResult.items.map(item => ({ label: item.label, price: item.price }))
                    : [],
                costs: this.costResult
            }
        }));
    }

    handleContinueWithoutEstimator() {
        this.dispatchEvent(new CustomEvent('estimatecomplete', {
            detail: { estimatedUnitPrice: null, breakdown: [], costs: null }
        }));
    }

    handleCancel() {
        this.dispatchEvent(new CustomEvent('cancel'));
    }

    // --- Utilities ---

    round4(val) {
        return Math.round(val * 10000) / 10000;
    }

    roundNickel(val) {
        return Math.ceil(val * 20) / 20;
    }

    reduceErrors(error) {
        if (typeof error === 'string') return error;
        if (error?.body?.message) return error.body.message;
        if (error?.message) return error.message;
        if (Array.isArray(error?.body)) {
            return error.body.map(e => e.message).join(', ');
        }
        return 'An unknown error occurred.';
    }
}
