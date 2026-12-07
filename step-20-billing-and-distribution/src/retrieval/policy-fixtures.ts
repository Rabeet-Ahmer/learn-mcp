/**
 * Two companies' sales policies, seeded by `npm run embed`.
 *
 * Company A allows a higher new-customer discount than Company B on purpose: asking
 * each company the same question must return that company's own rule, with its line.
 */

export interface PolicyDocumentFixture {
  documentId: string;
  title: string;
  text: string;
}

export interface PolicyCompanyFixture {
  key: "shared" | "enterprise";
  label: string;
  envVar: string;
  defaultOrgId: string;
  documents: readonly PolicyDocumentFixture[];
}

export const POLICY_COMPANIES: readonly PolicyCompanyFixture[] = [
  {
    key: "shared",
    label: "Alpha Distributors (shared tier)",
    envVar: "POLICY_ORG_SHARED",
    defaultOrgId: "org_demo_stockroom",
    documents: [
      {
        documentId: "discount-policy",
        title: "Discount and Pricing Policy",
        text: [
          "1. A standard discount of 10% may be offered to customers with more than 12 months of purchase history.",
          "2. The maximum discretionary discount for a new customer is 10 percent; larger discounts require manager approval.",
          "3. Discounts cannot be combined with free shipping on the same order.",
          "4. Seasonal promotions may raise the discount ceiling to 15% only with written finance approval.",
          "5. All approved discounts must be recorded on the order before it is confirmed.",
        ].join("\n"),
      },
      {
        documentId: "returns-policy",
        title: "Returns and Refunds Policy",
        text: [
          "1. Unopened items can be returned within 30 days of delivery for a full refund.",
          "2. Opened items can be returned within 14 days only if the seal is intact and the item is unused.",
          "3. Damaged or wrong items are refunded in full and Stockroom pays the return shipping.",
          "4. Perishable and cold-chain products cannot be returned once delivered.",
          "5. Refunds are issued to the original payment method within 7 business days.",
        ].join("\n"),
      },
      {
        documentId: "credit-terms",
        title: "Credit Terms Policy",
        text: [
          "1. New customers start on prepayment terms until two orders have been delivered.",
          "2. After two delivered orders, customers may request net 30 credit terms.",
          "3. The credit limit is capped at 200,000 PKR unless the finance team approves a higher limit.",
          "4. Invoices older than 30 days block new orders until payment is received.",
          "5. A 2% late fee applies to invoices more than 15 days overdue.",
        ].join("\n"),
      },
    ],
  },
  {
    key: "enterprise",
    label: "Beta Mega Retail (dedicated enterprise tier)",
    envVar: "POLICY_ORG_ENTERPRISE",
    defaultOrgId: "org_demo_stockroom_enterprise",
    documents: [
      {
        documentId: "discount-policy",
        title: "Discount and Pricing Policy",
        text: [
          "1. A standard discount of 5% may be offered to customers with more than 24 months of purchase history.",
          "2. The maximum discretionary discount for a new customer is 5 percent; larger discounts require finance approval.",
          "3. Discounts cannot be combined with free shipping or volume rebates on the same order.",
          "4. Seasonal promotions may raise the discount ceiling to 8% only with written approval from the account director.",
          "5. All approved discounts must be recorded on the order before it is confirmed.",
        ].join("\n"),
      },
      {
        documentId: "returns-policy",
        title: "Returns and Refunds Policy",
        text: [
          "1. Unopened items can be returned within 45 days of delivery for a full refund.",
          "2. Opened items can be returned within 21 days only if the seal is intact and the item is unused.",
          "3. Damaged or wrong items are refunded in full and Stockroom pays the return shipping.",
          "4. Perishable and cold-chain products cannot be returned once delivered.",
          "5. Refunds are issued to the original payment method within 10 business days.",
        ].join("\n"),
      },
      {
        documentId: "credit-terms",
        title: "Credit Terms Policy",
        text: [
          "1. New customers start on prepayment terms until three orders have been delivered.",
          "2. After three delivered orders, customers may request net 45 credit terms.",
          "3. The credit limit is capped at 1,000,000 PKR unless the finance team approves a higher limit.",
          "4. Invoices older than 45 days block new orders until payment is received.",
          "5. A 1% late fee applies to invoices more than 30 days overdue.",
        ].join("\n"),
      },
    ],
  },
];

export interface ProductFixture {
  sku: string;
  name: string;
  categoryName: string;
  catalogPrice: number;
  description: string;
}

/**
 * Cold-chain demo products loaded by `npm run embed` beside the policy passages.
 *
 * Search by meaning needs descriptive text that does not repeat the user's words, and
 * product-code questions need stable SKUs that word search can find. The eval and the
 * loader both read this list, so a failing question always points at real demo data.
 */
export const PRODUCT_CATALOG: Record<"shared" | "enterprise", readonly ProductFixture[]> = {
  shared: [
    {
      sku: "COLD-VAC-25",
      name: "Vaccine Cold Carrier 25L",
      categoryName: "Cold Chain",
      catalogPrice: 18500,
      description:
        "Insulated vaccine carrier with ice packs for keeping vaccines cold during last-mile delivery.",
    },
    {
      sku: "COLD-DISP-1",
      name: "Refrigerated Display Case 1m",
      categoryName: "Cold Chain",
      catalogPrice: 145000,
      description:
        "Refrigerated display case for chilled dairy products and cold storage in a retail store.",
    },
    {
      sku: "COLD-ROOM-8",
      name: "Modular Cold Room 8m²",
      categoryName: "Cold Chain",
      catalogPrice: 620000,
      description:
        "Walk-in cold room for bulk cold storage of perishable goods in a small warehouse.",
    },
    {
      sku: "COLD-BOX-60",
      name: "Insulated Cold Box 60L",
      categoryName: "Cold Chain",
      catalogPrice: 22000,
      description:
        "Portable insulated cold box for chilled medicines and food samples during transport.",
    },
  ],
  enterprise: [
    {
      sku: "ENT-FREEZER-9",
      name: "Portable Freezer Unit 9L",
      categoryName: "Cold Chain",
      catalogPrice: 26000,
      description:
        "Portable freezer unit for transporting frozen food and temperature-sensitive vaccines.",
    },
    {
      sku: "ENT-COLDROOM-20",
      name: "Enterprise Cold Room 20m²",
      categoryName: "Cold Chain",
      catalogPrice: 1250000,
      description:
        "Walk-in cold room for bulk cold storage of perishable goods in a distribution centre.",
    },
    {
      sku: "ENT-VACCINE-40",
      name: "Vaccine Transport Carrier 40L",
      categoryName: "Cold Chain",
      catalogPrice: 34000,
      description:
        "Large insulated vaccine transport carrier with ice packs for keeping vaccines cold.",
    },
    {
      sku: "ENT-DISPLAY-2",
      name: "Chilled Display Cabinet 2m",
      categoryName: "Cold Chain",
      catalogPrice: 210000,
      description:
        "Refrigerated display cabinet for chilled dairy and cold-chain retail products.",
    },
  ],
};

/** A stable, SQL-safe identifier for demo category and product IDs. */
export function toDemoId(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}
