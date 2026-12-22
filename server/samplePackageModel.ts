import type { Standard } from './estimateDefaults.js';
import type { DefaultPaymentTerm } from './workspaceModel.js';
import type { Db } from 'mongodb';
import { z } from 'zod';
import {
  id,
  name,
  notes,
  paise,
  sampleScopeSchema,
} from './structuredEstimate.js';

export const packageSource = z.strictObject({
  id,
  version: z.int().positive(),
});
export type PackageSource = z.infer<typeof packageSource>;

export const categories = [
  'Wedding Photography',
  'Ring Ceremony',
  'Pre-Wedding',
  'Baby Shower',
  'Baby Shoot',
  'Newborn All Functions',
  'Panchmasi',
  'Kanku Pagla',
  'Maternity',
  'Birthday',
  'Other Photography Services',
];

export const packageInput = z.strictObject({
  name,
  categoryId: id,
  description: notes,
  clientNotes: notes.optional(),
  confirmedDeliveryIds: z.array(id).max(60).optional(),
  inheritTax: z.boolean().optional(),
  customPayment: z.boolean().optional(),
  duration: z.string().trim().max(160),
  coverageDays: z.int().min(1).max(365),
  exclusions: notes,
  order: z.int().min(0).max(100000),
  visibility: z.enum(['public', 'link', 'private']),
  showPrice: z.boolean(),
  whatsapp: z.string().trim().max(500),
  cover: z
    .strictObject({
      alt: name,
      jpeg: z
        .string()
        .max(60000)
        .regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/),
    })
    .optional(),
  scope: sampleScopeSchema,
});
export type PackageInput = z.infer<typeof packageInput>;
export const hasImportedDeliveryWindow = (notes: string) =>
  /\bReference window:/i.test(notes);

export const packageCost = paise.nullable();
export const importedTaxPlaceholder =
  'Owner review required before client-facing use. Tax treatment remains unconfigured.';

export function packageInheritsTax(data: PackageInput) {
  if (data.inheritTax !== undefined) return data.inheritTax;
  const { tax } = data.scope;
  return tax.treatment === 'inactive'
    ? !tax.note
    : tax.note === importedTaxPlaceholder;
}
export type Contact = {
  name: string;
  phone: string;
  whatsapp: string;
  email: string;
  website: string;
  taxStatement: string;
};

export type PackageCategory = {
  _id: string;
  name: string;
  key: string;
  order: number;
};
export type PackageHead = {
  _id: string;
  token: string;
  version: number;
  revision: number;
  current?: number;
  websiteVersion?: number | null;
  currentVisibility?: PackageInput['visibility'];
  categoryId: string;
  name: string;
  order: number;
  archived: boolean;
};
export function websiteVersion(head: PackageHead) {
  return head.websiteVersion === undefined
    ? head.currentVisibility === 'public'
      ? head.current
      : undefined
    : (head.websiteVersion ?? undefined);
}

export type PackageQuotationDefaults = {
  standard: Standard;
  payments: DefaultPaymentTerm[];
};

export type PackageVersion = {
  deliveryNote?: string;
  issuedScope?: PackageInput['scope'];
  issuedDeliveryIds?: string[];
  issuedReviews?: PackageVersion['serviceReviews'];
  _id: string;
  packageId: string;
  version: number;
  token: string;
  savedAt: Date;
  data: PackageInput;
  serviceReviews?: {
    outputId: string;
    sensitive: boolean;
    confirmed?: {
      by: string;
      at: Date;
      reference: string;
      catalogue?: { id: string; revision: number };
    };
  }[];
  publishedAt?: Date;
  withdrawn?: boolean;
  categoryName?: string;
  contact?: Contact;
  pdfKey?: string;
  quotationDefaults?: PackageQuotationDefaults;
};

export function sampleCollections(db: Db) {
  return {
    packageCategories: db.collection<PackageCategory>(
      'samplePackageCategories',
    ),
    packageHeads: db.collection<PackageHead>('samplePackageHeads'),
    packageVersions: db.collection<PackageVersion>('samplePackageVersions'),
    packageCosts: db.collection<{ _id: string; paise: number | null }>(
      'samplePackageCosts',
    ),
    packageReceipts: db.collection<{
      _id: string;
      actor: string;
      digest: string;
      id: string;
    }>('samplePackageReceipts'),
  };
}
export async function ensureSampleIndexes(
  c: ReturnType<typeof sampleCollections>,
) {
  await Promise.all([
    c.packageCategories.createIndex({ key: 1 }, { unique: true }),
    c.packageHeads.createIndex({ token: 1 }, { unique: true }),
    c.packageHeads.createIndex({ categoryId: 1, order: 1, name: 1 }),
    c.packageVersions.createIndex({ token: 1 }, { unique: true }),
    c.packageVersions.createIndex(
      { packageId: 1, version: -1 },
      { unique: true },
    ),
  ]);
}
