@IsTest
private class ProductImageControllerTest {

    private static final String GOOD_URL = 'https://images.example.test/good.png';
    private static final String BAD_URL = 'https://images.example.test/missing.png';

    /** Returns 200 for GOOD_URL and 404 for anything else. */
    private class ImageCheckMock implements HttpCalloutMock {
        public HttpResponse respond(HttpRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(req.getEndpoint() == GOOD_URL ? 200 : 404);
            return res;
        }
    }

    private static Product2 product(String name, String code, String specialProgram, Id accountId,
            String thumbnail, String image, String description) {
        return new Product2(
            Name = name,
            ProductCode = code,
            IsActive = true,
            Account__c = accountId,
            Special_Program_SAP__c = specialProgram,
            Thumbnail_SAP__c = thumbnail,
            Image_SAP__c = image,
            Description = description
        );
    }

    private static PricebookEntry standardEntry(Id pricebookId, Id productId) {
        List<PricebookEntry> existing = [
            SELECT Id FROM PricebookEntry
            WHERE Pricebook2Id = :pricebookId AND Product2Id = :productId
            LIMIT 1
        ];
        if (!existing.isEmpty()) {
            PricebookEntry pbe = new PricebookEntry(Id = existing[0].Id, UnitPrice = 10, IsActive = true);
            update pbe;
            return pbe;
        }
        PricebookEntry pbe = new PricebookEntry(
            Pricebook2Id = pricebookId, Product2Id = productId, UnitPrice = 10, IsActive = true);
        insert pbe;
        return pbe;
    }

    private static ProductImageController.ProductModel modelFor(ProductImageController ctrl, String code) {
        for (ProductImageController.ProductModel pm : ctrl.ProductModels) {
            if (pm.ProductCode == code) {
                return pm;
            }
        }
        return null;
    }

    @IsTest
    static void buildsProductModelsForQuickNaCustomAndStandardProducts() {
        Id stdPricebookId = Test.getStandardPricebookId();

        Account acc = new Account(Name = 'Image Test Account');
        insert acc;

        Opportunity opp = new Opportunity(
            Name = 'Image Test Opportunity',
            StageName = 'Prospecting',
            CloseDate = Date.today().addDays(30),
            AccountId = acc.Id,
            Pricebook2Id = stdPricebookId
        );
        insert opp;

        Product2 quick = product('Quick Cap', 'PIC-QT', 'QuickTurn', acc.Id,
            GOOD_URL, null, 'Navy crown\nwhite rope');
        Product2 naCustom = product('NA Custom Cap', 'PIC-NAC', 'QuickTurnNAC', acc.Id,
            BAD_URL, GOOD_URL, 'Saved description');
        Product2 standard = product('Standard Cap', 'PIC-STD', null, acc.Id,
            BAD_URL, BAD_URL, null);
        insert new List<Product2>{ quick, naCustom, standard };

        // The standard cap's SAP image URLs are both broken, so its image comes from a file.
        ContentVersion file = new ContentVersion(
            Title = 'Standard Cap',
            PathOnClient = 'standard-cap.png',
            VersionData = Blob.valueOf('not really a png'),
            FirstPublishLocationId = standard.Id
        );
        insert file;

        Quote q = new Quote(
            Name = 'Image Test Quote',
            OpportunityId = opp.Id,
            Pricebook2Id = stdPricebookId,
            Min_Quantity_Tier__c = 1008,
            Max_Quantity_Tier__c = 144
        );
        insert q;

        insert new List<QuoteLineItem>{
            new QuoteLineItem(QuoteId = q.Id, PricebookEntryId = standardEntry(stdPricebookId, quick.Id).Id,
                Quantity = 1, UnitPrice = 7.90, X144_Ocean_Currency__c = 7.90,
                Custom_Description__c = 'Navy crown\r\nwhite rope '),
            new QuoteLineItem(QuoteId = q.Id, PricebookEntryId = standardEntry(stdPricebookId, naCustom.Id).Id,
                Quantity = 1, UnitPrice = 9.00, X144_Ocean_Currency__c = 9.00,
                Custom_Description__c = 'Different text for this quote'),
            new QuoteLineItem(QuoteId = q.Id, PricebookEntryId = standardEntry(stdPricebookId, standard.Id).Id,
                Quantity = 1, UnitPrice = 8.00, X144_Ocean_Currency__c = 8.00, X144_Air_Currency__c = 8.50)
        };

        Test.setMock(HttpCalloutMock.class, new ImageCheckMock());
        Test.startTest();
        ProductImageController ctrl = new ProductImageController(new ApexPages.StandardController(q));
        Test.stopTest();

        System.assertEquals(3, ctrl.ProductModels.size(), 'One model per quote line');

        ProductImageController.ProductModel quickModel = modelFor(ctrl, 'PIC-QT');
        System.assertEquals(true, quickModel.IsQuick, 'Quick Turn is presented as Quick');
        System.assertEquals(false, quickModel.ShowAir, 'Quick Turn has no Air prices');
        System.assertEquals(GOOD_URL, quickModel.ImageURL, 'A working thumbnail is used first');
        System.assertEquals(null, quickModel.Custom_Description,
            'A custom description equal to the product description is printed once');
        System.assertEquals(7.90, quickModel.X144_Ocean_Currency);

        ProductImageController.ProductModel nacModel = modelFor(ctrl, 'PIC-NAC');
        System.assertEquals(true, nacModel.IsQuick, 'North American Custom is presented like Quick Turn');
        System.assertEquals(false, nacModel.ShowAir, 'North American Custom has no Air prices');
        System.assertEquals(GOOD_URL, nacModel.ImageURL, 'Falls back to the full image when the thumbnail fails');
        System.assertEquals('Different text for this quote', nacModel.Custom_Description);

        ProductImageController.ProductModel standardModel = modelFor(ctrl, 'PIC-STD');
        System.assertEquals(false, standardModel.IsQuick);
        System.assertEquals(true, standardModel.ShowAir, 'Standard products keep Air prices');
        System.assertEquals(8.50, standardModel.X144_Air_Currency);
        System.assertEquals(file.Id, standardModel.ContentVersionId, 'The latest product file is attached');
        System.assertEquals('/sfc/servlet.shepherd/version/download/' + file.Id, standardModel.ImageURL,
            'Falls back to the product file when both SAP URLs fail');

        // Min and max were entered the wrong way round; the range is still 144-1008.
        System.assertEquals(false, ctrl.has72);
        System.assertEquals(true, ctrl.has144);
        System.assertEquals(true, ctrl.has288);
        System.assertEquals(true, ctrl.has576);
        System.assertEquals(true, ctrl.has1008);
        System.assertEquals(false, ctrl.has2592);
        System.assertEquals(false, ctrl.has50112);
    }

    @IsTest
    static void quoteWithoutTierRangeShowsEveryTierAndNoLines() {
        Id stdPricebookId = Test.getStandardPricebookId();
        Account acc = new Account(Name = 'Empty Quote Account');
        insert acc;
        Opportunity opp = new Opportunity(
            Name = 'Empty Quote Opportunity',
            StageName = 'Prospecting',
            CloseDate = Date.today().addDays(30),
            AccountId = acc.Id,
            Pricebook2Id = stdPricebookId
        );
        insert opp;
        Quote q = new Quote(Name = 'Empty Quote', OpportunityId = opp.Id, Pricebook2Id = stdPricebookId);
        insert q;

        Test.startTest();
        ProductImageController ctrl = new ProductImageController(new ApexPages.StandardController(q));
        Test.stopTest();

        System.assertEquals(0, ctrl.ProductModels.size());
        System.assertEquals(true, ctrl.has72);
        System.assertEquals(true, ctrl.has50112);
        System.assertEquals(0, ProductImageController.getLatestFileVersionsForProducts(null).size());
    }

    @IsTest
    static void comparesDescriptionsIgnoringLineEndingsAndOuterWhitespace() {
        System.assertEquals(true, ProductImageController.isSameText('Navy crown\r\nwhite rope ', 'Navy crown\nwhite rope'));
        System.assertEquals(false, ProductImageController.isSameText('Navy crown', 'Black crown'));
        System.assertEquals(false, ProductImageController.isSameText(null, 'Navy crown'));
        System.assertEquals(false, ProductImageController.isSameText('Navy crown', ''));
    }
}
